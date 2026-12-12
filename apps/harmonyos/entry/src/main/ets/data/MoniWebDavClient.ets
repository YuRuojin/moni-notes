import { rcp } from '@kit.RemoteCommunicationKit';
import { url, util, xml } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { MoniRemoteFile, MoniRemoteListing, MoniSyncFailure, MoniSyncProfile } from '../model/MoniSyncModels';
import { moniIsInternalName, moniTextBytes, moniValidatePath } from './MoniPaths';

const CONNECT_TIMEOUT_MS: number = 15000;
const TRANSFER_TIMEOUT_MS: number = 120000;
const MAX_REMOTE_ENTRIES: number = 100000;
const MAX_REMOTE_DEPTH: number = 32;
const TEMPORARY_SUFFIX: string = '.tmp';
const HTTP_NOT_FOUND: number = 404;
const PROPFIND_BODY: string = '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:getetag/>' +
  '<d:resourcetype/></d:prop></d:propfind>';

export class MoniNormalizedProfile {
  serverUrl: string;
  directory: string;

  constructor(serverUrl: string, directory: string) {
    this.serverUrl = serverUrl;
    this.directory = directory;
  }
}

export function moniSyncFailure(code: string, message: string): MoniSyncFailure {
  return new MoniSyncFailure(code, message, new Date().toISOString());
}

function defaultPort(protocol: string): string {
  return protocol === 'https:' ? '443' : '80';
}

function originOf(target: url.URL): string {
  const port: string = target.port.length > 0 && target.port !== defaultPort(target.protocol) ? `:${target.port}` : '';
  return `${target.protocol}//${target.hostname}${port}`;
}

// 服务器地址以斜杠结尾，远程目录只保留普通分段
export function moniNormalizeProfile(profile: MoniSyncProfile): MoniNormalizedProfile {
  const address: string = profile.serverUrl.trim();
  if (address.length === 0) {
    throw moniSyncFailure('webdav-address', '请填写服务器地址');
  }
  if (!/^https?:\/\//i.test(address)) {
    throw moniSyncFailure('webdav-address', '服务器地址需要以 https:// 或 http:// 开头');
  }
  let parsed: url.URL;
  try {
    parsed = url.URL.parseURL(address);
  } catch (error) {
    throw moniSyncFailure('webdav-address', `服务器地址格式无效：${(error as Error).message}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw moniSyncFailure('webdav-address', '服务器地址只支持 HTTP 与 HTTPS');
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw moniSyncFailure('webdav-address', '用户名与密码请填写在对应的输入框，服务器地址中不要包含它们');
  }
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    throw moniSyncFailure('webdav-address', '服务器地址不能包含查询参数或锚点');
  }
  if (parsed.protocol === 'http:' && !profile.allowCleartext) {
    throw moniSyncFailure('webdav-cleartext', 'HTTP 地址以明文传输密码，需要先开启明文连接');
  }
  const segments: string[] = profile.remoteDirectory.split('/').filter((part: string): boolean => part.length > 0);
  if (segments.some((part: string): boolean => part === '.' || part === '..')) {
    throw moniSyncFailure('webdav-address', '远程目录不能包含 . 或 ..');
  }
  if (segments.some((part: string): boolean => moniIsInternalName(part))) {
    throw moniSyncFailure('webdav-address', '远程目录的分段不能以点号开头或以 .tmp 结尾');
  }
  const path: string = parsed.pathname.endsWith('/') ? parsed.pathname : `${parsed.pathname}/`;
  return new MoniNormalizedProfile(`${originOf(parsed)}${path}`, segments.join('/'));
}

class MoniDavEntry {
  href: string;
  collection: boolean;
  etag: string;

  constructor(href: string, collection: boolean, etag: string) {
    this.href = href;
    this.collection = collection;
    this.etag = etag;
  }
}

class MoniListingParser {
  private readonly entries: MoniDavEntry[] = [];
  private text: string = '';
  private href: string = '';
  private etag: string = '';
  private collection: boolean = false;
  private found: boolean = true;

  parse(buffer: ArrayBuffer): MoniDavEntry[] {
    const parser: xml.XmlPullParser = new xml.XmlPullParser(buffer, 'utf-8');
    const handler: (eventType: xml.EventType, info: xml.ParseInfo) => boolean =
      (eventType: xml.EventType, info: xml.ParseInfo): boolean => this.onToken(eventType, info);
    parser.parseXml({
      supportDoctype: true,
      ignoreNameSpace: false,
      tokenValueCallbackFunction: handler
    });
    return this.entries;
  }

  // 只按元素的本地名称匹配，服务器使用任意名称空间前缀都能解析
  private onToken(eventType: xml.EventType, info: xml.ParseInfo): boolean {
    const qualified: string = info.getName();
    const name: string = qualified.substring(qualified.lastIndexOf(':') + 1).toLowerCase();
    if (eventType === xml.EventType.START_TAG) {
      this.text = '';
      if (name === 'response') {
        this.href = '';
        this.etag = '';
        this.collection = false;
      } else if (name === 'collection') {
        this.collection = true;
      } else if (name === 'propstat') {
        this.found = true;
      }
    } else if (eventType === xml.EventType.TEXT || eventType === xml.EventType.CDSECT ||
      eventType === xml.EventType.ENTITY_REFERENCE) {
      this.text += info.getText();
    } else if (eventType === xml.EventType.END_TAG) {
      if (name === 'href' && this.href.length === 0) {
        this.href = this.text.trim();
      } else if (name === 'status') {
        this.found = this.text.split(' ').includes('200');
      } else if (name === 'getetag' && this.found) {
        this.etag = this.text.trim();
      } else if (name === 'response') {
        this.entries.push(new MoniDavEntry(this.href, this.collection, this.etag));
      }
      this.text = '';
    }
    return true;
  }
}

function describeTarget(path: string): string {
  return path.length > 0 ? `“${path}”` : '远程目录';
}

function httpFailure(status: number, method: string, path: string): MoniSyncFailure {
  const target: string = describeTarget(path);
  if (status === 401) {
    return moniSyncFailure('unauthorized', '服务器拒绝了用户名或密码，请检查登录信息（HTTP 401）');
  }
  if (status === 403) {
    return moniSyncFailure('forbidden', `服务器禁止 ${method} ${target}，请检查账号权限（HTTP 403）`);
  }
  if (status === HTTP_NOT_FOUND) {
    return moniSyncFailure('webdav-not-found', `服务器上找不到${target}（HTTP 404）`);
  }
  if (status === 405) {
    return moniSyncFailure('webdav-not-allowed', `服务器不接受 ${method} ${target}（HTTP 405）`);
  }
  if (status === 409) {
    return moniSyncFailure('webdav-parent', `写入${target}时上级目录不存在（HTTP 409）`);
  }
  if (status === 412) {
    return moniSyncFailure('webdav-precondition', `${target}在服务器上已被其他设备修改（HTTP 412）`);
  }
  if (status === 423) {
    return moniSyncFailure('webdav-locked', `${target}在服务器上已被锁定（HTTP 423）`);
  }
  if (status === 507) {
    return moniSyncFailure('webdav-storage', `服务器存储空间不足，无法写入${target}（HTTP 507）`);
  }
  return moniSyncFailure('webdav-http', `服务器返回 HTTP ${status}：${method} ${target}`);
}

const NETWORK_MESSAGES: Map<number, string> = new Map<number, string>([
  [1007900003, '服务器地址格式无效'],
  [1007900005, '无法解析代理服务器地址'],
  [1007900006, '无法解析服务器域名'],
  [1007900007, '无法连接服务器'],
  [1007900018, '文件传输中断'],
  [1007900028, '连接服务器超时'],
  [1007900035, 'TLS 连接失败'],
  [1007900056, '接收服务器数据失败'],
  [1007900060, '服务器证书校验失败'],
  [1007900070, '服务器磁盘空间不足'],
  [1007900091, '服务器响应无效'],
  [1007900201, '系统禁止明文 HTTP 连接']
]);

function networkFailure(error: BusinessError, method: string, label: string): MoniSyncFailure {
  const detail: string = error.message.length > 0 ? ` ${error.message}` : '';
  const reason: string = NETWORK_MESSAGES.get(error.code) ?? `网络请求失败（${error.code}${detail}）`;
  const hint: string = '，请检查网络连接与服务器地址，本地正文没有改动';
  return moniSyncFailure(error.code === 1007900201 ? 'webdav-cleartext' : 'webdav-network',
    `${reason}${hint}：${method} ${describeTarget(label)}`);
}

function isNotFound(error: Error): boolean {
  return (error as MoniSyncFailure).code === 'webdav-not-found';
}

function strongEtag(value: string, path: string): string {
  if (value.length === 0 || value.startsWith('W/') || value === '*') {
    throw moniSyncFailure('webdav-etag', `服务器没有为${describeTarget(path)}提供强 ETag，无法判断远程文件是否变化，已停止同步`);
  }
  return value;
}

export class MoniWebDavClient {
  private readonly session: rcp.Session;
  private readonly serverUrl: string;
  private readonly directory: string;
  // 远程目录本身的地址，目录响应里的资源地址相对它换算
  private readonly rootUrl: string;

  constructor(profile: MoniSyncProfile, password: string) {
    const normalized: MoniNormalizedProfile = moniNormalizeProfile(profile);
    this.serverUrl = normalized.serverUrl;
    this.directory = normalized.directory;
    this.rootUrl = this.absoluteUrl(this.directory.split('/').filter((part: string): boolean => part.length > 0),
      true);
    const headers: rcp.RequestHeaders = {};
    if (profile.username.length > 0) {
      const token: Uint8Array = moniTextBytes(`${profile.username}:${password}`);
      headers['authorization'] = `Basic ${new util.Base64Helper().encodeToStringSync(token)}`;
    }
    this.session = rcp.createSession({
      headers: headers,
      requestConfiguration: {
        transfer: {
          autoRedirect: true,
          timeout: { connectMs: CONNECT_TIMEOUT_MS, transferMs: TRANSFER_TIMEOUT_MS }
        },
        // 非 2xx 响应也要交给调用方：状态码与响应头是判断认证、权限与冲突的依据
        processing: {
          validateResponse: (): boolean => true
        }
      }
    });
  }

  close(): void {
    this.session.close();
  }

  // 以服务器地址为基准拼接地址，目录地址以斜杠结尾，每个分段单独编码
  private absoluteUrl(segments: string[], collection: boolean): string {
    if (segments.length === 0) {
      return this.serverUrl;
    }
    const encoded: string = segments.map((part: string): string => encodeURIComponent(part)).join('/');
    return collection ? `${this.serverUrl}${encoded}/` : `${this.serverUrl}${encoded}`;
  }

  // 仓库内路径相对远程目录；远程目录本身由 absoluteUrl 与 ensureRoot 直接处理
  resourceUrl(relativePath: string, collection: boolean): string {
    if (relativePath.length > 0) {
      moniValidatePath(relativePath);
    }
    const segments: string[] = this.directory.split('/').filter((part: string): boolean => part.length > 0);
    for (const part of relativePath.split('/')) {
      if (part.length > 0) {
        segments.push(part);
      }
    }
    return this.absoluteUrl(segments, collection);
  }

  // 一次 HTTP 请求。label 是写入错误消息的仓库内路径，临时文件也以最终路径描述
  private async perform(method: string, address: string, label: string, headers: rcp.RequestHeaders,
    content: rcp.RequestContent | undefined,
    destination: rcp.ResponseBodyDestination | undefined): Promise<rcp.Response> {
    const request: rcp.Request = new rcp.Request(address, method, headers, content);
    if (destination !== undefined) {
      request.destination = destination;
    }
    let response: rcp.Response;
    try {
      response = await this.session.fetch(request);
    } catch (error) {
      throw networkFailure(error as BusinessError, method, label);
    }
    // 请求地址不含凭据，只记录方法与状态，便于定位服务器兼容问题
    hilog.info(0x0000, 'MoniDav', `${method} ${address} -> ${response.statusCode}`);
    if (response.statusCode >= 200 && response.statusCode < 300) {
      return response;
    }
    throw httpFailure(response.statusCode, method, label);
  }

  private request(method: string, relativePath: string, collection: boolean, headers: rcp.RequestHeaders,
    content: rcp.RequestContent | undefined,
    destination: rcp.ResponseBodyDestination | undefined): Promise<rcp.Response> {
    return this.perform(method, this.resourceUrl(relativePath, collection), relativePath, headers, content,
      destination);
  }

  private propfindHeaders(depth: string): rcp.RequestHeaders {
    return { 'depth': depth, 'content-type': 'application/xml; charset=utf-8' };
  }

  private parseBody(response: rcp.Response): MoniDavEntry[] {
    const body: ArrayBuffer | undefined = response.body;
    if (body === undefined) {
      throw moniSyncFailure('webdav-xml', '服务器的目录响应没有内容');
    }
    try {
      return new MoniListingParser().parse(body);
    } catch (error) {
      throw moniSyncFailure('webdav-xml', `无法解析服务器的目录响应：${(error as Error).message}`);
    }
  }

  private async entriesAt(relativePath: string, depth: string, collection: boolean): Promise<MoniDavEntry[]> {
    const response: rcp.Response = await this.request('PROPFIND', relativePath, collection,
      this.propfindHeaders(depth), PROPFIND_BODY, undefined);
    return this.parseBody(response);
  }

  private async propfind(relativePath: string, depth: string): Promise<MoniDavEntry[]> {
    return this.entriesAt(relativePath, depth, true);
  }

  // 目录或文件不存在时返回 undefined
  private async find(relativePath: string, depth: string, collection: boolean): Promise<MoniDavEntry[] | undefined> {
    try {
      return await this.entriesAt(relativePath, depth, collection);
    } catch (error) {
      if (isNotFound(error as Error)) {
        return undefined;
      }
      throw error as Error;
    }
  }

  // 服务器地址本身必须是可枚举的 WebDAV 目录
  async probeServer(): Promise<void> {
    let response: rcp.Response;
    try {
      response = await this.perform('PROPFIND', this.serverUrl, '', this.propfindHeaders('0'), PROPFIND_BODY,
        undefined);
    } catch (error) {
      if (isNotFound(error as Error)) {
        throw moniSyncFailure('webdav-not-found', '服务器地址不存在，请检查地址路径（HTTP 404）');
      }
      if ((error as MoniSyncFailure).code === 'webdav-not-allowed') {
        throw moniSyncFailure('webdav-protocol', '服务器地址不支持 WebDAV（PROPFIND 返回 HTTP 405）');
      }
      throw error as Error;
    }
    if (response.statusCode !== 207 || this.parseBody(response).length === 0) {
      throw moniSyncFailure('webdav-protocol',
        `服务器地址没有返回 WebDAV 目录内容（HTTP ${response.statusCode}），请确认地址指向 WebDAV 服务`);
    }
  }

  // 远程目录不存在时逐级创建，返回是否新建了目录
  async ensureRoot(): Promise<boolean> {
    if ((await this.find('', '0', true)) !== undefined) {
      return false;
    }
    const segments: string[] = this.directory.split('/').filter((part: string): boolean => part.length > 0);
    const prefix: string[] = [];
    for (const part of segments) {
      prefix.push(part);
      await this.makeCollectionAt(prefix);
    }
    return true;
  }

  private async makeCollectionAt(segments: string[]): Promise<void> {
    try {
      await this.perform('MKCOL', this.absoluteUrl(segments, true), segments.join('/'), {}, undefined, undefined);
    } catch (error) {
      if ((error as MoniSyncFailure).code !== 'webdav-not-allowed') {
        throw error as Error;
      }
    }
  }

  // 目录已经存在时返回 false
  async makeCollection(relativePath: string): Promise<boolean> {
    try {
      await this.request('MKCOL', relativePath, true, {}, undefined, undefined);
      return true;
    } catch (error) {
      if ((error as MoniSyncFailure).code === 'webdav-not-allowed') {
        return false;
      }
      throw error as Error;
    }
  }

  // 把目录响应中的资源地址换算成相对远程目录的路径
  private decodeHref(href: string): string {
    const base: url.URL = url.URL.parseURL(this.rootUrl);
    let target: url.URL;
    try {
      target = url.URL.parseURL(href, this.rootUrl);
    } catch (error) {
      throw moniSyncFailure('webdav-href', `目录响应包含无效的资源地址：${href}`);
    }
    if (originOf(target) !== originOf(base) || !target.pathname.startsWith(base.pathname)) {
      throw moniSyncFailure('webdav-href', `目录响应包含远程目录之外的资源地址：${href}`);
    }
    let relative: string = target.pathname.substring(base.pathname.length);
    if (relative.endsWith('/')) {
      relative = relative.substring(0, relative.length - 1);
    }
    if (relative.length === 0) {
      return '';
    }
    try {
      return relative.split('/').map((part: string): string => decodeURIComponent(part)).join('/');
    } catch (error) {
      throw moniSyncFailure('webdav-href', `目录响应的路径不是 UTF-8 编码：${href}`);
    }
  }

  // 逐级枚举远程目录。枚举中途失败会直接抛出，不会返回不完整的快照
  async list(): Promise<MoniRemoteListing> {
    const files: Map<string, MoniRemoteFile> = new Map<string, MoniRemoteFile>();
    const collections: string[] = [];
    const temporaryFiles: string[] = [];
    const pending: string[] = [''];
    const visited: Set<string> = new Set<string>();
    while (pending.length > 0) {
      const directory: string = pending.pop() as string;
      if (visited.has(directory)) {
        continue;
      }
      visited.add(directory);
      if (visited.size > MAX_REMOTE_ENTRIES) {
        throw moniSyncFailure('webdav-limit', '远程目录的条目数量超过上限');
      }
      const entries: MoniDavEntry[] | undefined = await this.find(directory, '1', true);
      if (entries === undefined) {
        throw moniSyncFailure('webdav-not-found', `枚举远程目录时${describeTarget(directory)}已不存在`);
      }
      for (const entry of entries) {
        const path: string = this.decodeHref(entry.href);
        const hidden: boolean = path.split('/').some((part: string): boolean => part.startsWith('.'));
        // 目录自身与点号开头的隐藏条目不参与同步，隐藏的临时文件单独记录以便清理
        if (path === directory || (hidden && !path.endsWith(TEMPORARY_SUFFIX))) {
          continue;
        }
        if (entry.collection) {
          if (path.split('/').length > MAX_REMOTE_DEPTH) {
            throw moniSyncFailure('webdav-limit', '远程目录的层级过深');
          }
          collections.push(path);
          pending.push(path);
        } else if (hidden) {
          temporaryFiles.push(path);
        } else {
          files.set(path, new MoniRemoteFile(path, strongEtag(entry.etag, path)));
        }
      }
    }
    return new MoniRemoteListing(files, collections, temporaryFiles);
  }

  // 列出目录下的直接子条目；目录不存在时返回 undefined
  async children(relativePath: string): Promise<string[] | undefined> {
    const entries: MoniDavEntry[] | undefined = await this.find(relativePath, '1', true);
    if (entries === undefined) {
      return undefined;
    }
    const children: string[] = [];
    for (const entry of entries) {
      const path: string = this.decodeHref(entry.href);
      if (path !== relativePath) {
        children.push(path);
      }
    }
    return children;
  }

  // 文件不存在时返回 undefined
  async stat(relativePath: string): Promise<MoniRemoteFile | undefined> {
    const entries: MoniDavEntry[] | undefined = await this.find(relativePath, '0', false);
    if (entries === undefined) {
      return undefined;
    }
    if (entries.length === 1 && !entries[0].collection) {
      return new MoniRemoteFile(relativePath, strongEtag(entries[0].etag, relativePath));
    }
    for (const entry of entries) {
      if (!entry.collection && this.decodeHref(entry.href) === relativePath) {
        return new MoniRemoteFile(relativePath, strongEtag(entry.etag, relativePath));
      }
    }
    throw moniSyncFailure('webdav-protocol', `服务器没有返回${describeTarget(relativePath)}的文件属性`);
  }

  async requireStat(relativePath: string): Promise<MoniRemoteFile> {
    const file: MoniRemoteFile | undefined = await this.stat(relativePath);
    if (file === undefined) {
      throw moniSyncFailure('webdav-not-found', `服务器上找不到${describeTarget(relativePath)}（HTTP 404）`);
    }
    return file;
  }

  // 下载到本地路径，返回远程文件当前的强 ETag
  async download(relativePath: string, destinationPath: string): Promise<string> {
    const destination: rcp.DownloadToFile = { kind: 'file', file: destinationPath };
    const response: rcp.Response = await this.request('GET', relativePath, false, {}, undefined, destination);
    const etag: string = (response.headers['etag'] ?? '').trim();
    if (etag.length > 0 && !etag.startsWith('W/')) {
      return etag;
    }
    return (await this.requireStat(relativePath)).etag;
  }

  // 正文先写入远程临时文件，再由调用方移动到最终路径
  async upload(finalPath: string, temporaryPath: string, sourcePath: string): Promise<void> {
    const content: rcp.RequestContent = new rcp.UploadFromFile(sourcePath);
    await this.perform('PUT', this.resourceUrl(temporaryPath, false), finalPath, {}, content, undefined);
  }

  // 远程移动是原子操作，目标地址的上级目录由调用方先创建
  async move(from: string, to: string, overwrite: boolean): Promise<void> {
    const headers: rcp.RequestHeaders = {
      'destination': this.resourceUrl(to, false),
      'overwrite': overwrite ? 'T' : 'F'
    };
    await this.request('MOVE', from, false, headers, undefined, undefined);
  }

  async remove(relativePath: string, collection: boolean): Promise<void> {
    await this.request('DELETE', relativePath, collection, {}, undefined, undefined);
  }
}
