#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { ThemeValidationError, themeManifestSchema, validateThemeManifest } from '@moni-notes/theme-sdk';
import * as z from 'zod/v4';
import { callCore } from './core.js';
import { pluginAuthoringGuide } from './guide.js';

const vaultId = z.string().min(1).describe('已获得授权的 Vault UUID。');
const documentId = z.string().min(1).describe('文档 UUID，不随文件重命名改变。');
const operationId = z.string().regex(/^mcp:[A-Za-z0-9._:-]+$/).describe('唯一且可重试的幂等标识，以 mcp: 开头，例如 mcp:550e8400-e29b-41d4-a716-446655440000。');

async function respond(execute: () => Promise<unknown>) {
  try {
    const result = await execute();
    return { content: [{ type: 'text' as const, text: JSON.stringify(result ?? null, null, 2) }] };
  } catch (error) {
    return {
      isError: true,
      content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }],
    };
  }
}

function createServer() {
  const server = new McpServer({ name: 'moni-notes', version: '0.1.0' });

  server.registerTool('list_vaults', {
    description: '列出当前连接获得读取或写入授权的 Moni Notes Vault。',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true },
  }, async () => respond(() => callCore('list_vaults', {})));

  server.registerTool('get_vault', {
    description: '读取已授权 Vault 的元数据和当前 treeRevision。创建文档前使用此工具取得 baseTreeRevision。',
    inputSchema: z.object({ vaultId }),
    annotations: { readOnlyHint: true },
  }, async (input) => respond(() => callCore('get_vault', input)));

  server.registerTool('search_documents', {
    description: '在指定的已授权 Vault 中搜索标题、路径与 Markdown 正文。',
    inputSchema: z.object({ vaultId, query: z.string().min(1).max(200) }),
    annotations: { readOnlyHint: true },
  }, async (input) => respond(() => callCore('search_documents', input)));

  server.registerTool('read_document', {
    description: '读取指定文档的 Markdown、元数据、修订号和 Yjs 状态。',
    inputSchema: z.object({ vaultId, documentId }),
    annotations: { readOnlyHint: true },
  }, async (input) => respond(() => callCore('read_document', input)));

  server.registerTool('list_backlinks', {
    description: '列出链接到指定文档的笔记、位置和小标题。',
    inputSchema: z.object({ vaultId, documentId }),
    annotations: { readOnlyHint: true },
  }, async (input) => respond(() => callCore('list_backlinks', input)));

  server.registerTool('get_revision', {
    description: '读取指定文档的当前修订号和更新时间。',
    inputSchema: z.object({ vaultId, documentId }),
    annotations: { readOnlyHint: true },
  }, async (input) => respond(() => callCore('get_revision', input)));

  server.registerTool('list_changes', {
    description: '读取文档修订历史，包含 operationId 和来源；可按文档筛选，最多返回 200 条。',
    inputSchema: z.object({
      vaultId,
      documentId: documentId.optional(),
      limit: z.number().int().min(1).max(200).default(50),
    }),
    annotations: { readOnlyHint: true },
  }, async (input) => respond(() => callCore('list_changes', input)));

  server.registerTool('create_document', {
    description: '在已授权 Vault 中创建 Markdown 笔记。baseTreeRevision 必须来自最新目录状态，operationId 用于安全重试。',
    inputSchema: z.object({
      vaultId,
      parentId: z.string().min(1).nullable().describe('父目录 UUID；根目录使用 null。'),
      name: z.string().min(1).describe('不含扩展名的笔记名称。'),
      initialContent: z.string().default(''),
      baseTreeRevision: z.number().int().nonnegative(),
      operationId,
    }),
  }, async (input) => respond(() => callCore('create_document', input)));

  server.registerTool('apply_document_patch', {
    description: '把文档修改为目标 Markdown 正文。content 是完整目标内容，baseRevision 必须等于读取时的修订号；Rust 核心会生成 CRDT 增量并记录 mcp 来源。',
    inputSchema: z.object({
      vaultId,
      documentId,
      content: z.string(),
      baseRevision: z.number().int().nonnegative(),
      operationId,
    }),
  }, async (input) => respond(() => callCore('apply_document_patch', input)));

  server.registerTool('get_plugin_manifest_schema', {
    description: '取得插件 manifest.json 的 JSON Schema。创作插件前同时调用 get_plugin_authoring_guide。',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true },
  }, async () => respond(() => callCore('get_plugin_manifest_schema', {})));

  server.registerTool('get_plugin_authoring_guide', {
    description: '取得 Moni Notes 插件 Worker API、结构化视图、权限、示例和安装契约。',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true },
  }, async () => respond(async () => pluginAuthoringGuide));

  server.registerTool('get_theme_schema', {
    description: '取得 Moni Notes 主题清单的 JSON Schema：令牌、语义部件、可声明的属性与取值语法。创作主题前调用。',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true },
  }, async () => respond(async () => themeManifestSchema()));

  server.registerTool('validate_theme', {
    description: '校验主题清单，通过时返回规范化结果，未通过时返回全部问题。清单通过后放进插件 manifest.json 的 themes 里安装。',
    inputSchema: z.object({ manifest: z.record(z.string(), z.unknown()).describe('完整的主题清单对象。') }),
    annotations: { readOnlyHint: true },
  }, async (input) => respond(async () => {
    try {
      return { valid: true, theme: validateThemeManifest(input.manifest) };
    } catch (error) {
      if (error instanceof ThemeValidationError) return { valid: false, issues: error.issues };
      throw error;
    }
  }));

  server.registerTool('list_plugins', {
    description: '列出已安装插件及其清单、权限和启用状态。需要插件管理授权。',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true },
  }, async () => respond(() => callCore('list_plugins', {})));

  server.registerTool('install_plugin', {
    description: '安装或更新插件。直接创作时传 files：路径到文本内容的映射，必须包含 manifest.json；安装已有包时传 source：本地目录或 ZIP 的绝对路径。enabled 缺省为 true。需要插件管理授权。',
    inputSchema: z.object({
      source: z.string().min(1).optional(),
      files: z.record(z.string(), z.string()).optional(),
      enabled: z.boolean().default(true),
    }).refine((input) => Number(input.source !== undefined) + Number(input.files !== undefined) === 1, {
      message: 'source 与 files 必须且只能提供一个。',
    }),
  }, async (input) => respond(() => callCore('install_plugin', input)));

  server.registerTool('set_plugin_enabled', {
    description: '启用或禁用已安装插件，立即更新命令、主题和视图。需要插件管理授权。',
    inputSchema: z.object({ pluginId: z.string().min(1), enabled: z.boolean() }),
  }, async (input) => respond(() => callCore('set_plugin_enabled', input)));

  server.registerTool('remove_plugin', {
    description: '卸载插件并删除它的独立存储，不修改 Vault 正文。需要插件管理授权。',
    inputSchema: z.object({ pluginId: z.string().min(1) }),
    annotations: { destructiveHint: true },
  }, async (input) => respond(() => callCore('remove_plugin', input)));

  return server;
}

serveStdio(createServer, {
  transport: new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 24 * 1024 * 1024 }),
  onerror: (error) => console.error(error.message),
});
