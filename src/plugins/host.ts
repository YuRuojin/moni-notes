import { registerPluginCommands, type CommandContext, type CommandDefinition } from '../commands/registry';
import { failureMessage, onPluginSyncRequested, onVaultChange, vaultApi } from '../lib/vaultApi';
import { showNotice } from '../lib/notify';
import { registerTheme, unregisterTheme } from '../themes/registry';
import type { ThemePlugin } from '../themes/types';
import type { InstalledPlugin, PluginManifest, ViewEvent, ViewNode } from './types';
import type { PluginSyncRequest, PluginSyncResult, SyncStatus } from '../types';

interface PluginRuntime {
  installed: InstalledPlugin;
  worker: Worker | null;
}

interface ViewState {
  pluginId: string;
  viewId: string;
  root: ViewNode | null;
  error: string | null;
}

interface WorkerCall {
  kind: 'call';
  id: number;
  method: string;
  params: Record<string, unknown>;
}

type ProviderOutcome = { status: SyncStatus; message?: string | null; pending?: number; conflicts?: number };

type WorkerMessage =
  | WorkerCall
  | { kind: 'render'; viewId: string; root: ViewNode }
  | { kind: 'command-result'; commandCallId: number; error: string | null }
  | { kind: 'sync-result'; requestId: string; error: string | null; result: ProviderOutcome | null }
  | { kind: 'sync-test-result'; testCallId: number; error: string | null; result: unknown };

const runtimes = new Map<string, PluginRuntime>();
const loaded = new Map<string, InstalledPlugin>();
const cleanups = new Map<string, () => void>();
const views = new Map<string, ViewState>();
const viewListeners = new Map<string, Set<() => void>>();
const runtimeListeners = new Set<() => void>();
const errors = new Map<string, string>();
const pendingCommands = new Map<number, { pluginId: string; resolve: () => void; reject: (error: Error) => void }>();
const pendingTests = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
const syncTimeouts = new Map<string, ReturnType<typeof setTimeout>>();
const syncRequests = new Map<string, PluginSyncRequest>();
let commandCallId = 0;
let testCallId = 0;
let activeVaultId: string | null = null;
let syncPromise: Promise<void> = Promise.resolve();
let runtimeVersion = 0;

function notifyRuntime() {
  runtimeVersion += 1;
  runtimeListeners.forEach((listener) => listener());
}

function viewKey(pluginId: string, viewId: string) {
  return `${pluginId}:${viewId}`;
}

function notifyViews(key: string) {
  viewListeners.get(key)?.forEach((listener) => listener());
  notifyRuntime();
}

function requirePermission(manifest: PluginManifest, permission: PluginManifest['permissions'][number]) {
  if (!manifest.permissions.includes(permission)) throw new Error(`插件没有声明 ${permission} 权限。`);
}

function requireCurrentVault(vaultId: unknown) {
  if (typeof vaultId !== 'string' || !vaultId || vaultId !== activeVaultId) {
    throw new Error('插件只能访问当前窗口已经打开的仓库。');
  }
  return vaultId;
}

function requiredString(value: unknown, label: string) {
  if (typeof value !== 'string' || !value) throw new Error(`${label}必须是非空字符串。`);
  return value;
}

function requiredText(value: unknown, label: string) {
  if (typeof value !== 'string') throw new Error(`${label}必须是字符串。`);
  return value;
}

function assertViewNode(value: unknown, depth = 0): asserts value is ViewNode {
  if (depth > 20 || !value || typeof value !== 'object') throw new Error('插件视图结构无效。');
  const node = value as Partial<ViewNode> & { children?: unknown; text?: unknown; label?: unknown };
  if (node.type === 'row' || node.type === 'column') {
    if (!Array.isArray(node.children) || node.children.length > 200) throw new Error('插件视图子节点无效。');
    node.children.forEach((child) => assertViewNode(child, depth + 1));
    return;
  }
  if (node.type === 'text' || node.type === 'heading') {
    if (typeof node.text !== 'string' || node.text.length > 10000) throw new Error('插件文本节点无效。');
    return;
  }
  if (node.type === 'button') {
    if (typeof node.id !== 'string' || typeof node.label !== 'string') throw new Error('插件按钮节点无效。');
    return;
  }
  if (node.type === 'input') {
    if (typeof node.id !== 'string' || typeof node.value !== 'string') throw new Error('插件输入节点无效。');
    return;
  }
  throw new Error('插件使用了不支持的视图节点。');
}

async function handleCall(runtime: PluginRuntime, call: WorkerCall) {
  const { manifest } = runtime.installed;
  const params = call.params;
  switch (call.method) {
    case 'document.read': {
      requirePermission(manifest, 'documents:read');
      const vaultId = requireCurrentVault(params.vaultId);
      return vaultApi.readDocument(vaultId, requiredString(params.documentId, '文档标识'));
    }
    case 'document.search': {
      requirePermission(manifest, 'documents:read');
      return vaultApi.search(requireCurrentVault(params.vaultId), requiredString(params.query, '搜索内容'));
    }
    case 'document.apply': {
      requirePermission(manifest, 'documents:write');
      const vaultId = requireCurrentVault(params.vaultId);
      if (!Array.isArray(params.updates)) throw new Error('文档更新必须是数组。');
      const updates = params.updates.map((update) => {
        if (!Array.isArray(update) || update.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255)) {
          throw new Error('文档更新包含无效字节。');
        }
        return update;
      });
      if (typeof params.baseRevision !== 'number') throw new Error('文档更新缺少基础修订号。');
      return vaultApi.applyDocument(
        vaultId,
        requiredString(params.documentId, '文档标识'),
        updates,
        params.baseRevision,
        crypto.randomUUID(),
      );
    }
    case 'sync.vault':
      requirePermission(manifest, 'sync:manage');
      return vaultApi.pluginSyncVault(manifest.id, requiredString(params.vaultId, '仓库标识'));
    case 'sync.readDocument':
      requirePermission(manifest, 'sync:manage');
      return vaultApi.pluginSyncDocumentRead(
        manifest.id,
        requiredString(params.vaultId, '仓库标识'),
        requiredString(params.documentId, '文档标识'),
      );
    case 'sync.saveDocument':
      requirePermission(manifest, 'sync:manage');
      if (typeof params.baseRevision !== 'number') throw new Error('文档更新缺少基础修订号。');
      return vaultApi.pluginSyncDocumentSave(
        manifest.id,
        requiredString(params.vaultId, '仓库标识'),
        requiredString(params.documentId, '文档标识'),
        requiredText(params.content, '目标正文'),
        params.baseRevision,
        `plugin:${crypto.randomUUID()}`,
      );
    case 'sync.readAsset':
      requirePermission(manifest, 'sync:manage');
      return vaultApi.pluginSyncAssetRead(
        manifest.id,
        requiredString(params.vaultId, '仓库标识'),
        requiredString(params.assetId, '附件标识'),
      );
    case 'sync.importAsset':
      requirePermission(manifest, 'sync:manage');
      if (!Array.isArray(params.data) || typeof params.baseTreeRevision !== 'number') throw new Error('附件参数无效。');
      return vaultApi.pluginSyncAssetImport(
        manifest.id,
        requiredString(params.vaultId, '仓库标识'),
        requiredString(params.noteId, '文档标识'),
        requiredString(params.originalName, '附件名称'),
        params.data,
        params.baseTreeRevision,
        `plugin:${crypto.randomUUID()}`,
      );
    case 'storage.get':
      requirePermission(manifest, 'storage');
      return vaultApi.pluginStorageGet(manifest.id, requiredString(params.key, '存储键'));
    case 'storage.set':
      requirePermission(manifest, 'storage');
      return vaultApi.pluginStorageSet(manifest.id, requiredString(params.key, '存储键'), params.value);
    case 'notify':
      showNotice(requiredString(params.message, '提示内容'));
      return null;
    default:
      throw new Error(`未知插件能力：${call.method}`);
  }
}

function workerPreamble(networkDomains: string[]) {
  return `
const allowedDomains = new Set(${JSON.stringify(networkDomains)});
const assertNetwork = (value) => {
  const url = new URL(String(value));
  if (!allowedDomains.has(url.hostname)) throw new Error('插件没有访问这个网络域名的权限。');
};
const nativeFetch = self.fetch.bind(self);
self.fetch = (input, init) => {
  assertNetwork(typeof input === 'string' || input instanceof URL ? input : input.url);
  return nativeFetch(input, init);
};
const NativeWebSocket = self.WebSocket;
self.WebSocket = class extends NativeWebSocket {
  constructor(url, protocols) { assertNetwork(url); super(url, protocols); }
};
const NativeEventSource = self.EventSource;
self.EventSource = class extends NativeEventSource {
  constructor(url, options) { assertNetwork(url); super(url, options); }
};
const NativeXmlHttpRequest = self.XMLHttpRequest;
self.XMLHttpRequest = class extends NativeXmlHttpRequest {
  open(method, url, ...args) { assertNetwork(url); return super.open(method, url, ...args); }
};
const handlers = { commands: new Map(), views: new Map(), events: new Map(), syncProviders: new Map() };
let callId = 0;
const pending = new Map();
const renderView = async (viewId, context) => {
  const handler = handlers.views.get(viewId);
  if (!handler || !handler.render) throw new Error('视图尚未注册。');
  const root = await handler.render(context);
  self.postMessage({ kind: 'render', viewId, root });
};
const renderAll = async (context) => {
  for (const viewId of handlers.views.keys()) await renderView(viewId, context);
};
self.onmessage = async (event) => {
  const message = event.data;
  if (message.kind === 'call-result') {
    const request = pending.get(message.id);
    pending.delete(message.id);
    if (!request) return;
    if (message.error) request.reject(new Error(message.error));
    else request.resolve(message.value);
    return;
  }
  try {
    if (message.kind === 'command') {
      const handler = handlers.commands.get(message.commandId);
      if (!handler) throw new Error('命令尚未注册。');
      await handler(message.context);
      await renderAll({ vaultId: message.context.vaultId });
      self.postMessage({ kind: 'command-result', commandCallId: message.commandCallId, error: null });
    } else if (message.kind === 'render-request') {
      await renderView(message.viewId, message.context);
    } else if (message.kind === 'view-event') {
      const handler = handlers.views.get(message.event.viewId);
      if (handler && handler.event) await handler.event(message.event);
      await renderAll({});
    } else if (message.kind === 'sync-request') {
      const provider = handlers.syncProviders.get(message.providerId);
      if (!provider || typeof provider.sync !== 'function') throw new Error('同步提供者尚未注册 sync。');
      const result = await provider.sync(message.context);
      self.postMessage({ kind: 'sync-result', requestId: message.requestId, result: result || null, error: null });
    } else if (message.kind === 'sync-test') {
      const provider = handlers.syncProviders.get(message.providerId);
      if (!provider || typeof provider.test !== 'function') throw new Error('同步提供者尚未注册 test。');
      const result = await provider.test(message.context);
      self.postMessage({ kind: 'sync-test-result', testCallId: message.testCallId, result, error: null });
    } else if (message.kind === 'vault-event') {
      const handler = handlers.events.get(message.eventName);
      if (handler) await handler(message.event);
    }
  } catch (error) {
    if (message.kind === 'command') {
      self.postMessage({ kind: 'command-result', commandCallId: message.commandCallId, error: error instanceof Error ? error.message : String(error) });
    } else if (message.kind === 'sync-request') {
      self.postMessage({ kind: 'sync-result', requestId: message.requestId, result: null, error: error instanceof Error ? error.message : String(error) });
    } else if (message.kind === 'sync-test') {
      self.postMessage({ kind: 'sync-test-result', testCallId: message.testCallId, result: null, error: error instanceof Error ? error.message : String(error) });
    } else {
      self.postMessage({ kind: 'render', viewId: message.viewId || '', root: { type: 'text', text: error instanceof Error ? error.message : String(error), muted: true } });
    }
  }
};
const call = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++callId;
  pending.set(id, { resolve, reject });
  self.postMessage({ kind: 'call', id, method, params });
});
self.moni = Object.freeze({
  call,
  command(id, handler) { handlers.commands.set(id, handler); },
  view(id, handler) { handlers.views.set(id, handler); },
  on(eventName, handler) { handlers.events.set(eventName, handler); },
  syncProvider(id, handler) { handlers.syncProviders.set(id, handler); },
});
`;
}

function commandDefinitions(manifest: PluginManifest): CommandDefinition[] {
  return manifest.commands.map((command) => ({
    id: `plugin:${manifest.id}:${command.id}`,
    label: command.title,
    description: command.description || command.title,
    scopes: ['global'],
    defaults: command.defaultBinding ? [command.defaultBinding] : [],
    editable: true,
  }));
}

function requestRender(runtime: PluginRuntime, viewId: string) {
  runtime.worker?.postMessage({ kind: 'render-request', viewId, context: { vaultId: activeVaultId } });
}

function completeProviderSync(requestId: string, error: string | null, result: ProviderOutcome | null) {
  const request = syncRequests.get(requestId);
  if (!request) return;
  syncRequests.delete(requestId);
  const timeout = syncTimeouts.get(requestId);
  if (timeout) clearTimeout(timeout);
  syncTimeouts.delete(requestId);
  const pluginId = request.providerId.split(':')[1];
  if (!pluginId) return;
  const payload: PluginSyncResult = {
    requestId,
    status: error ? 'offlineWaiting' : result?.status ?? 'synced',
    message: error ?? result?.message ?? null,
    pending: result?.pending ?? 0,
    conflicts: result?.conflicts ?? 0,
  };
  void vaultApi.pluginSyncComplete(pluginId, request.vaultId, payload)
    .catch((reason: unknown) => showNotice(`插件同步状态无法保存：${failureMessage(reason)}`, 'error'));
}

function startWorker(installed: InstalledPlugin, source: string) {
  const preamble = workerPreamble(installed.manifest.networkDomains);
  const blob = new Blob([preamble, '\n', source], { type: 'text/javascript' });
  const url = URL.createObjectURL(blob);
  const worker = new Worker(url, { type: 'module' });
  URL.revokeObjectURL(url);
  const runtime: PluginRuntime = { installed, worker };
  worker.onmessage = (event: MessageEvent<WorkerMessage>) => {
    const message = event.data;
    if (message.kind === 'command-result') {
      const pending = pendingCommands.get(message.commandCallId);
      pendingCommands.delete(message.commandCallId);
      if (pending) {
        if (message.error) pending.reject(new Error(message.error));
        else pending.resolve();
      }
      return;
    }
    if (message.kind === 'sync-result') {
      completeProviderSync(message.requestId, message.error, message.result);
      return;
    }
    if (message.kind === 'sync-test-result') {
      const pending = pendingTests.get(message.testCallId);
      pendingTests.delete(message.testCallId);
      if (pending) {
        if (message.error) pending.reject(new Error(message.error));
        else pending.resolve(message.result);
      }
      return;
    }
    if (message.kind === 'render') {
      const key = viewKey(installed.manifest.id, message.viewId);
      try {
        assertViewNode(message.root);
        views.set(key, { pluginId: installed.manifest.id, viewId: message.viewId, root: message.root, error: null });
      } catch (error) {
        views.set(key, { pluginId: installed.manifest.id, viewId: message.viewId, root: null, error: failureMessage(error) });
      }
      notifyViews(key);
      return;
    }
    void handleCall(runtime, message).then(
      (value) => worker.postMessage({ kind: 'call-result', id: message.id, value }),
      (error: unknown) => worker.postMessage({ kind: 'call-result', id: message.id, error: failureMessage(error) }),
    );
  };
  worker.onerror = (event) => {
    const message = event.message || '插件 Worker 运行失败。';
    errors.set(installed.manifest.id, message);
    showNotice(`插件「${installed.manifest.name}」运行失败：${message}`, 'error');
    notifyRuntime();
  };
  for (const view of installed.manifest.views) requestRender(runtime, view.id);
  return runtime;
}

async function start(installed: InstalledPlugin) {
  errors.delete(installed.manifest.id);
  const registeredThemes: string[] = [];
  let cleanupCommands: (() => void) | null = null;
  try {
    for (const theme of installed.manifest.themes) {
      const id = `${installed.manifest.id}:${theme.id}`;
      const label = `${installed.manifest.name} · ${theme.label}`;
      // 清单里出现部件声明、盒尺寸开关或光效开关时按第二版主题注册，否则保持只含令牌的第一版
      const manifest: ThemePlugin = theme.slots || theme.allowBoxSize !== undefined || theme.effects !== undefined
        ? { apiVersion: 2, id, label, tokens: theme.tokens, slots: theme.slots, allowBoxSize: theme.allowBoxSize, effects: theme.effects }
        : { apiVersion: 1, id, label, tokens: theme.tokens };
      registerTheme(manifest);
      registeredThemes.push(id);
    }
    const unregisterCommands = registerPluginCommands(installed.manifest.id, commandDefinitions(installed.manifest));
    cleanupCommands = unregisterCommands;
    let runtime: PluginRuntime = { installed, worker: null };
    if (installed.manifest.main) {
      const bytes = await vaultApi.pluginReadResource(installed.manifest.id, installed.manifest.main);
      runtime = startWorker(installed, new TextDecoder().decode(new Uint8Array(bytes)));
      runtimes.set(installed.manifest.id, runtime);
    }
    loaded.set(installed.manifest.id, installed);
    cleanups.set(installed.manifest.id, () => {
      unregisterCommands();
      registeredThemes.forEach(unregisterTheme);
      runtime.worker?.terminate();
      for (const view of installed.manifest.views) views.delete(viewKey(installed.manifest.id, view.id));
    });
  } catch (error) {
    cleanupCommands?.();
    registeredThemes.forEach(unregisterTheme);
    errors.set(installed.manifest.id, failureMessage(error));
    throw error;
  }
}

function stop(pluginId: string) {
  for (const request of syncRequests.values()) {
    if (request.providerId.startsWith(`plugin:${pluginId}:`)) {
      completeProviderSync(request.requestId, '同步插件已经停用。', null);
    }
  }
  for (const [id, pending] of pendingCommands) {
    if (pending.pluginId === pluginId) {
      pendingCommands.delete(id);
      pending.reject(new Error('插件已经停用，命令结束。'));
    }
  }
  cleanups.get(pluginId)?.();
  cleanups.delete(pluginId);
  loaded.delete(pluginId);
  runtimes.delete(pluginId);
  errors.delete(pluginId);
  notifyRuntime();
}

async function synchronize() {
  const installed = await vaultApi.pluginList();
  const enabledIds = new Set(installed.filter((plugin) => plugin.enabled).map((plugin) => plugin.manifest.id));
  for (const id of [...cleanups.keys()]) {
    if (!enabledIds.has(id)) stop(id);
  }
  for (const plugin of installed) {
    if (!plugin.enabled) continue;
    const current = cleanups.has(plugin.manifest.id);
    const currentInstalled = loaded.get(plugin.manifest.id);
    const unchanged = current && currentInstalled?.manifest.version === plugin.manifest.version;
    if (unchanged) continue;
    if (current) stop(plugin.manifest.id);
    try {
      await start(plugin);
    } catch (error) {
      showNotice(`插件「${plugin.manifest.name}」无法启用：${failureMessage(error)}`, 'error');
    }
  }
  notifyRuntime();
}

export const pluginHost = {
  sync() {
    const next = syncPromise.catch(() => undefined).then(synchronize);
    syncPromise = next;
    return next;
  },
  setActiveVault(vaultId: string | null) {
    activeVaultId = vaultId;
    for (const runtime of runtimes.values()) {
      for (const view of runtime.installed.manifest.views) requestRender(runtime, view.id);
      if (runtime.installed.manifest.events.includes('vault.changed')) {
        runtime.worker?.postMessage({ kind: 'vault-event', eventName: 'vault.changed', event: { vaultId } });
      }
    }
  },
  canExecute(commandId: string) {
    if (!commandId.startsWith('plugin:')) return false;
    const [, pluginId] = commandId.split(':');
    return Boolean(pluginId && runtimes.get(pluginId)?.worker);
  },
  async execute(commandId: string, context: CommandContext) {
    const [, pluginId, contributionId] = commandId.split(':');
    const runtime = runtimes.get(pluginId);
    if (!runtime?.worker) throw new Error('插件命令当前不可用。');
    const id = ++commandCallId;
    return new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        pendingCommands.delete(id);
        reject(new Error('插件命令执行超时。'));
      }, 10000);
      const complete = () => clearTimeout(timeout);
      const originalResolve = resolve;
      pendingCommands.set(id, {
        pluginId,
        resolve: () => { complete(); originalResolve(); },
        reject: (error) => { complete(); reject(error); },
      });
      runtime.worker?.postMessage({
        kind: 'command',
        commandCallId: id,
        commandId: contributionId,
        context: {
          vaultId: activeVaultId,
          nodeId: context.nodeId,
          noteId: context.noteId,
          text: context.text,
          linkTarget: context.linkTarget,
        },
      });
    });
  },
  testSyncProvider(providerId: string, vaultId: string) {
    const [, pluginId, contributionId] = providerId.split(':');
    const runtime = runtimes.get(pluginId);
    if (!runtime?.worker) return Promise.reject(new Error('同步插件当前不可用。'));
    const id = ++testCallId;
    return new Promise<unknown>((resolve, reject) => {
      pendingTests.set(id, { resolve, reject });
      setTimeout(() => {
        if (!pendingTests.delete(id)) return;
        reject(new Error('同步插件连接测试超时。'));
      }, 15000);
      runtime.worker?.postMessage({
        kind: 'sync-test',
        testCallId: id,
        providerId: contributionId,
        context: { vaultId },
      });
    });
  },
  runSyncProvider(request: PluginSyncRequest) {
    if (syncRequests.has(request.requestId)) return;
    const [, pluginId, contributionId] = request.providerId.split(':');
    syncRequests.set(request.requestId, request);
    const timeout = setTimeout(() => {
      completeProviderSync(request.requestId, '同步插件执行超时。', null);
    }, 60000);
    syncTimeouts.set(request.requestId, timeout);
    const runtime = runtimes.get(pluginId);
    if (!runtime?.worker) {
      completeProviderSync(request.requestId, '同步插件当前不可用。', null);
      return;
    }
    runtime.worker.postMessage({
      kind: 'sync-request',
      requestId: request.requestId,
      providerId: contributionId,
      context: { vaultId: request.vaultId },
    });
  },
  listSyncProviders() {
    const result: { id: string; plugin: InstalledPlugin; provider: PluginManifest['syncProviders'][number] }[] = [];
    for (const runtime of runtimes.values()) {
      for (const provider of runtime.installed.manifest.syncProviders) {
        result.push({ id: `plugin:${runtime.installed.manifest.id}:${provider.id}`, plugin: runtime.installed, provider });
      }
    }
    return result;
  },
  listViews(slot: string) {
    const result: { plugin: InstalledPlugin; view: PluginManifest['views'][number] }[] = [];
    for (const runtime of runtimes.values()) {
      for (const view of runtime.installed.manifest.views) {
        if (view.slot === slot) result.push({ plugin: runtime.installed, view });
      }
    }
    return result;
  },
  getRuntimeVersion() {
    return runtimeVersion;
  },
  subscribe(listener: () => void) {
    runtimeListeners.add(listener);
    return () => { runtimeListeners.delete(listener); };
  },
  subscribeView(pluginId: string, viewId: string, listener: () => void) {
    const key = viewKey(pluginId, viewId);
    const group = viewListeners.get(key) ?? new Set<() => void>();
    group.add(listener);
    viewListeners.set(key, group);
    return () => { group.delete(listener); };
  },
  getView(pluginId: string, viewId: string): ViewState | null {
    return views.get(viewKey(pluginId, viewId)) ?? null;
  },
  sendViewEvent(pluginId: string, event: ViewEvent) {
    runtimes.get(pluginId)?.worker?.postMessage({ kind: 'view-event', event });
  },
  getError(pluginId: string) {
    return errors.get(pluginId) ?? null;
  },
  async installEvents() {
    const stopVault = await onVaultChange((event) => {
      for (const runtime of runtimes.values()) {
        if (!runtime.installed.manifest.events.includes('document.changed')) continue;
        if (!runtime.installed.manifest.permissions.includes('documents:read')) continue;
        if (event.vaultId !== activeVaultId) continue;
        runtime.worker?.postMessage({ kind: 'vault-event', eventName: 'document.changed', event });
      }
    });
    const stopSync = await onPluginSyncRequested((request) => pluginHost.runSyncProvider(request));
    const pending = await vaultApi.pluginSyncPending();
    pending.forEach((request) => pluginHost.runSyncProvider(request));
    return () => {
      stopVault();
      stopSync();
    };
  },
};
