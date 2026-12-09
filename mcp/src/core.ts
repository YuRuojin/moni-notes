import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

interface ConnectionConfig {
  version: number;
  enabled: boolean;
  token: string;
  endpoint: string;
}

interface CoreError {
  code: string;
  message: string;
  details?: unknown;
}

function configDirectory() {
  const override = process.env.MONI_NOTES_CONFIG_DIR;
  if (override) {
    if (!isAbsolute(override)) throw new Error('MONI_NOTES_CONFIG_DIR 必须是绝对路径。');
    return override;
  }
  if (process.platform === 'win32') {
    const root = process.env.APPDATA;
    if (!root) throw new Error('无法确定 Windows 应用配置目录：APPDATA 未设置。');
    return join(root, 'com.moni.notes');
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'com.moni.notes');
  }
  const root = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(root, 'com.moni.notes');
}

async function connection(): Promise<ConnectionConfig> {
  const path = join(configDirectory(), 'mcp.json');
  let value: unknown;
  try {
    value = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    throw new Error(`无法读取 Moni Notes 外部 Agent 连接配置 ${path}：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!value || typeof value !== 'object') throw new Error('Moni Notes 外部 Agent 连接配置无效。');
  const config = value as Partial<ConnectionConfig>;
  if (config.version !== 1 || typeof config.enabled !== 'boolean' || typeof config.token !== 'string' || typeof config.endpoint !== 'string') {
    throw new Error('Moni Notes 外部 Agent 连接配置缺少必需字段。');
  }
  if (!config.enabled) throw new Error('请先在 Moni Notes 设置的外部 Agent 页面启用接口。');
  if (!config.endpoint) throw new Error('Moni Notes 本地接口尚未启动，请先打开应用。');
  const endpoint = new URL(config.endpoint);
  if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1') {
    throw new Error('Moni Notes 本地接口地址无效。');
  }
  return config as ConnectionConfig;
}

export async function callCore(method: string, params: Record<string, unknown>): Promise<unknown> {
  const config = await connection();
  const response = await fetch(`${config.endpoint}/rpc`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ method, params }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Moni Notes 本地接口返回 HTTP ${response.status}。`);
  const value = await response.json() as { result?: unknown; error?: CoreError };
  if (value.error) throw new Error(`[${value.error.code}] ${value.error.message}`);
  if (!Object.hasOwn(value, 'result')) throw new Error('Moni Notes 本地接口响应缺少 result。');
  return value.result;
}
