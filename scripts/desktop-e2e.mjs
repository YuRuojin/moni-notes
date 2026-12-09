import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const work = fileURLToPath(new URL('../.scratch/', import.meta.url));
const pluginPackage = fileURLToPath(new URL('./fixtures/local-counter/', import.meta.url));
const syncProviderPackage = fileURLToPath(new URL('./fixtures/local-sync-provider/', import.meta.url));
const mcpServer = fileURLToPath(new URL('../mcp/dist/index.js', import.meta.url));
const debugPort = process.env.MONI_NOTES_CDP_PORT ?? '9333';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function connect() {
  for (let attempt = 0; attempt < 180; attempt += 1) {
    try {
      const targets = await fetch(`http://127.0.0.1:${debugPort}/json/list`).then((response) => response.json());
      const target = targets.find((item) => item.type === 'page' && item.url.includes('localhost:5173'));
      if (target) return new Cdp(target.webSocketDebuggerUrl);
    } catch {}
    await wait(1000);
  }
  throw new Error('Tauri WebView 调试端点没有就绪。');
}

class Cdp {
  constructor(url) {
    this.socket = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.errors = [];
    this.socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const pending = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (!pending) return;
        if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
        else pending.resolve(message.result);
      }
      if (message.method === 'Runtime.exceptionThrown') this.errors.push(message.params.exceptionDetails);
    };
  }

  async open() {
    await new Promise((resolve, reject) => {
      this.socket.onopen = resolve;
      this.socket.onerror = reject;
    });
    await this.call('Runtime.enable');
  }

  call(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.call('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  }

  async waitFor(expression, description, timeout = 30000) {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      if (await evaluateBool(this, expression)) return;
      await wait(200);
    }
    throw new Error(`等待超时：${description}\n${await this.evaluate('document.body.innerText')}`);
  }
}

async function evaluateBool(cdp, expression) {
  return Boolean(await cdp.evaluate(`(async () => { try { return Boolean(await (${expression})); } catch { return false; } })()`));
}

async function click(cdp, selector) {
  await cdp.evaluate(`(() => { const element = document.querySelector(${JSON.stringify(selector)}); if (!element) throw new Error('找不到点击目标 ${selector}'); element.click(); })()`);
}

async function clickText(cdp, selector, text) {
  await cdp.evaluate(`(() => {
    const element = [...document.querySelectorAll(${JSON.stringify(selector)})].find((item) => item.textContent.includes(${JSON.stringify(text)}));
    if (!element) throw new Error('找不到文本点击目标 ${text}');
    element.click();
  })()`);
}

async function setSwitch(cdp, selector, checked) {
  await cdp.evaluate(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) throw new Error('找不到开关 ${selector}');
    if ((element.getAttribute('aria-checked') === 'true') !== ${checked}) element.click();
  })()`);
  await cdp.waitFor(`(() => { const element = document.querySelector(${JSON.stringify(selector)}); return element?.getAttribute('aria-checked') === '${checked}' && !element?.disabled; })()`, `开关 ${selector}`);
}

const cdp = await connect();
await cdp.open();
await cdp.waitFor("document.querySelector('.launcher-shell') || document.querySelector('.app-shell')", '启动器或仓库工作区');
const vaultName = `桌面验收-${Date.now()}`;
const parent = work;
await cdp.evaluate(`(async () => {
  const { vaultApi } = await import('/src/lib/vaultApi.ts');
  await vaultApi.createVault(${JSON.stringify(parent)}, ${JSON.stringify(vaultName)}, 'personal', true);
})()`);
await cdp.evaluate('window.location.reload()');
await cdp.waitFor("document.querySelector('.app-shell')", '仓库工作区');
await cdp.evaluate(`(() => {
  const input = document.querySelector('#global-note-search');
  if (input && input.value) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, '');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
})()`);
await cdp.waitFor("document.querySelectorAll('.tree-row-note').length > 0", '新手笔记目录');
await click(cdp, '.tree-row-note');
await cdp.waitFor("document.querySelector('.cm-content')", 'CodeMirror 编辑器');
await cdp.waitFor("document.querySelector('.right-panel')", '笔记信息栏');

await cdp.evaluate(`(async () => {
  const { vaultApi } = await import('/src/lib/vaultApi.ts');
  const schema = await vaultApi.pluginManifestSchema();
  if (schema.type !== 'object') throw new Error('插件 JSON Schema 不可用');
  await vaultApi.pluginImport(${JSON.stringify(pluginPackage)});
})()`);
await cdp.waitFor("document.querySelector('[data-plugin-view=\"counter\"] iframe')", '插件 sandbox 视图');
await cdp.waitFor("(await import('/src/plugins/host.ts')).pluginHost.getView('local-counter', 'counter')?.root?.children?.[0]?.text === '本地插件已运行'", 'Worker 视图渲染');

const initialCount = Number(await cdp.evaluate(`(async () => (await import('/src/lib/vaultApi.ts')).vaultApi.pluginStorageGet('local-counter', 'count'))()`)) || 0;
await cdp.evaluate(`(async () => {
  const { commandBus } = await import('/src/commands/registry.ts');
  await commandBus.execute('plugin:local-counter:increment', { scope: 'global' });
})()`);
await wait(400);
const expectedCount = initialCount + 1;
assert.equal(await cdp.evaluate(`(async () => (await import('/src/lib/vaultApi.ts')).vaultApi.pluginStorageGet('local-counter', 'count'))()`), expectedCount);
await cdp.waitFor(`(await import('/src/plugins/host.ts')).pluginHost.getView('local-counter', 'counter')?.root?.children?.[1]?.text === ${JSON.stringify(`当前计数：${expectedCount}`)}`, '命令后的视图刷新');

await cdp.evaluate(`(async () => {
  const { commandBus } = await import('/src/commands/registry.ts');
  await commandBus.execute('plugin:local-counter:denied-read', { scope: 'global' });
})()`);
await wait(400);
const permissionError = await cdp.evaluate(`(async () => (await import('/src/lib/vaultApi.ts')).vaultApi.pluginStorageGet('local-counter', 'permission-error'))()`);
assert.match(String(permissionError), /documents:read/);

assert.equal(await cdp.evaluate(`(async () => (await import('/src/themes/index.ts')).listThemes().some((theme) => theme.id === 'local-counter:ocean'))()`), true);

await click(cdp, '.topbar-actions button[aria-label="设置"]');
await cdp.waitFor("document.querySelector('[role=\"dialog\"]')", '设置弹窗');
await clickText(cdp, '.settings-nav-item', '插件');
await cdp.waitFor("document.querySelector('.plugin-card[data-plugin-id=\"local-counter\"]')", '插件管理卡片');
await cdp.waitFor("document.querySelector('.plugin-card [role=\"switch\"]')", '插件开关');
const counterSwitch = '.plugin-card[data-plugin-id="local-counter"] [role="switch"]';
await setSwitch(cdp, counterSwitch, false);
await cdp.waitFor("!document.querySelector('[data-plugin-view=\"counter\"]')", '禁用后移除插件视图');
assert.equal(await cdp.evaluate(`(async () => (await import('/src/themes/index.ts')).listThemes().some((theme) => theme.id === 'local-counter:ocean'))()`), false);
await setSwitch(cdp, counterSwitch, true);
await cdp.waitFor("document.querySelector('[data-plugin-view=\"counter\"] iframe')", '重新启用插件视图');
await cdp.evaluate('window.location.reload()');
await cdp.waitFor("document.querySelector('.app-shell') && document.querySelector('[data-plugin-view=\"counter\"] iframe')", '重启后恢复插件启用状态');
assert.equal(await cdp.evaluate(`(async () => (await import('/src/lib/vaultApi.ts')).vaultApi.pluginStorageGet('local-counter', 'count'))()`), expectedCount);
await click(cdp, '.topbar-actions button[aria-label="设置"]');
await cdp.waitFor("document.querySelector('[role=\"dialog\"]')", '重载后的设置弹窗');

await clickText(cdp, '.settings-nav-item', '外观');
await cdp.evaluate(`(() => {
  const row = [...document.querySelectorAll('.setting-row')].find((item) => item.textContent.includes('低负载模式'));
  const control = row?.querySelector('[role="switch"]');
  if (!control) throw new Error('找不到低负载模式开关');
  if (control.getAttribute('aria-checked') !== 'true') control.click();
})()`);
await cdp.waitFor("document.documentElement.dataset.motion === 'reduced' && document.documentElement.dataset.pattern === 'off'", '低负载模式');
await click(cdp, 'button[aria-label="关闭设置"]');

await cdp.evaluate(`(() => { document.querySelector('.cm-content')?.focus(); })()`);
await cdp.call('Input.insertText', { text: '\n桌面端到端写入标记' });
await wait(1200);
const saved = await cdp.evaluate(`(async () => {
  const { vaultApi } = await import('/src/lib/vaultApi.ts');
  const id = document.querySelector('.tree-row-note')?.dataset.noteId;
  return (await vaultApi.readDocument((await vaultApi.sessionBoot(null)).active.vault.id, id)).content;
})()`);
assert.match(saved, /桌面端到端写入标记/);

await cdp.evaluate(`(() => {
  const input = document.querySelector('#global-note-search');
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  setter.call(input, '桌面端到端写入标记');
  input.dispatchEvent(new Event('input', { bubbles: true }));
})()`);
await cdp.waitFor("document.querySelectorAll('.search-result').length > 0", '当前仓库搜索结果');
await click(cdp, '.vault-switcher-button');
await cdp.waitFor("document.querySelector('.vault-switcher-panel')", '仓库快速切换面板');
await cdp.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape' });
await cdp.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape' });
await click(cdp, '.topbar-actions button[aria-label="设置"]');
await cdp.waitFor("document.querySelector('[role=\"dialog\"]')", '卸载前的设置弹窗');
await clickText(cdp, '.settings-nav-item', '插件');
await cdp.waitFor("document.querySelector('.plugin-card[data-plugin-id=\"local-counter\"]')", '卸载前的插件卡片');
await clickText(cdp, '.plugin-card button', '卸载');
await cdp.waitFor("[...document.querySelectorAll('.plugin-card button')].some((button) => button.textContent.includes('确认卸载'))", '卸载确认');
await clickText(cdp, '.plugin-card button', '确认卸载');
await cdp.waitFor("!document.querySelector('.plugin-card[data-plugin-id=\"local-counter\"]')", '卸载插件记录');
await cdp.waitFor("!document.querySelector('[data-plugin-view=\"counter\"]')", '卸载插件并移除运行时');

const active = await cdp.evaluate(`(async () => (await import('/src/lib/vaultApi.ts')).vaultApi.sessionBoot(null).then((snapshot) => snapshot.active))()`);
assert.ok(active);
await clickText(cdp, '.settings-nav-item', '外部 Agent');
await cdp.waitFor("document.querySelector('.mcp-settings')", '外部 Agent 设置');
await setSwitch(cdp, '[aria-labelledby="mcp-enabled-label"]', true);
await setSwitch(cdp, '[aria-labelledby="mcp-plugins-label"]', true);
await setSwitch(cdp, `[aria-label="读取 ${active.vault.name}"]`, true);
await setSwitch(cdp, `[aria-label="写入 ${active.vault.name}"]`, true);
const mcpUi = await cdp.evaluate(`(async () => (await import('/src/lib/vaultApi.ts')).vaultApi.mcpConfig())()`);
assert.equal(mcpUi.enabled, true);
assert.equal(mcpUi.plugins, true);
assert.equal(mcpUi.vaults[active.vault.id].read, true);
assert.equal(mcpUi.vaults[active.vault.id].write, true);
assert.match(await cdp.evaluate("document.querySelector('.mcp-connection').textContent"), /npx -y @moni-notes\/mcp/);

const mcpClient = new Client({ name: 'moni-notes-desktop-e2e', version: '1.0.0' });
const mcpTransport = new StdioClientTransport({
  command: process.execPath,
  args: [mcpServer],
  env: { ...process.env },
  stderr: 'pipe',
  maxBufferSize: 24 * 1024 * 1024,
});
const mcpRaw = (name, args = {}) => mcpClient.callTool({ name, arguments: args });
async function mcpCall(name, args = {}) {
  const result = await mcpRaw(name, args);
  assert.equal(result.isError, undefined, `${name}: ${result.content[0]?.text}`);
  return JSON.parse(result.content[0].text);
}

try {
  await mcpClient.connect(mcpTransport);
  const { tools } = await mcpClient.listTools();
  assert.ok(tools.some((tool) => tool.name === 'install_plugin'));
  const vaults = await mcpCall('list_vaults');
  assert.ok(vaults.some((vault) => vault.id === active.vault.id));
  const schema = await mcpCall('get_plugin_manifest_schema');
  assert.equal(schema.type, 'object');
  const guide = await mcpCall('get_plugin_authoring_guide');
  assert.equal(guide.manifest.apiVersion, 1);

  const suffix = Date.now().toString();
  const targetName = `MCP目标-${suffix}`;
  const vaultState = await mcpCall('get_vault', { vaultId: active.vault.id });
  assert.equal(typeof vaultState.treeRevision, 'number');
  const target = await mcpCall('create_document', {
    vaultId: active.vault.id,
    parentId: null,
    name: targetName,
    initialContent: '# MCP 目标',
    baseTreeRevision: vaultState.treeRevision,
    operationId: `mcp:create-target-${suffix}`,
  });
  const targetId = target.selectedId;
  const targetRead = await mcpCall('read_document', { vaultId: active.vault.id, documentId: targetId });
  assert.equal(targetRead.content, '# MCP 目标');
  assert.equal(targetRead.revision, 0);
  assert.equal((await mcpCall('get_revision', { vaultId: active.vault.id, documentId: targetId })).revision, 0);
  assert.ok((await mcpCall('search_documents', { vaultId: active.vault.id, query: targetName })).hits.some((hit) => hit.note.id === targetId));

  const source = await mcpCall('create_document', {
    vaultId: active.vault.id,
    parentId: null,
    name: `MCP来源-${suffix}`,
    initialContent: `[[${targetName}]]`,
    baseTreeRevision: target.treeRevision,
    operationId: `mcp:create-source-${suffix}`,
  });
  assert.ok((await mcpCall('list_backlinks', { vaultId: active.vault.id, documentId: targetId })).some((link) => link.note.id === source.selectedId));

  const saved = await mcpCall('apply_document_patch', {
    vaultId: active.vault.id,
    documentId: targetId,
    content: '# MCP 已修改\n\n由外部 Agent 写入。',
    baseRevision: 0,
    operationId: `mcp:save-target-${suffix}`,
  });
  assert.equal(saved.revision, 1);
  const repeated = await mcpCall('apply_document_patch', {
    vaultId: active.vault.id,
    documentId: targetId,
    content: '# MCP 已修改\n\n由外部 Agent 写入。',
    baseRevision: 0,
    operationId: `mcp:save-target-${suffix}`,
  });
  assert.equal(repeated.revision, 1);
  const stale = await mcpRaw('apply_document_patch', {
    vaultId: active.vault.id,
    documentId: targetId,
    content: '过期内容',
    baseRevision: 0,
    operationId: `mcp:stale-target-${suffix}`,
  });
  assert.equal(stale.isError, true);
  assert.match(stale.content[0].text, /document-revision/);
  const changes = await mcpCall('list_changes', { vaultId: active.vault.id, documentId: targetId });
  assert.equal(changes[0].source, 'mcp');
  assert.equal(changes.filter((change) => change.operationId === `mcp:save-target-${suffix}`).length, 1);

  const pluginId = `agent-mcp-${suffix}`;
  const installed = await mcpCall('install_plugin', {
    enabled: true,
    files: {
      'manifest.json': JSON.stringify({
        apiVersion: 1,
        id: pluginId,
        name: 'MCP 创作插件',
        version: '1.0.0',
        minAppVersion: '0.1.0',
        description: '由真实 MCP Client 提交',
        main: 'main.js',
        permissions: [],
        networkDomains: [],
        themes: [],
        commands: [],
        views: [{ id: 'agent-view', title: 'Agent 视图', slot: 'rightPanel' }],
        events: [],
      }),
      'main.js': "moni.view('agent-view', { render: async () => ({ type: 'text', text: 'MCP 插件已运行' }) });\n",
    },
  });
  assert.equal(installed.manifest.id, pluginId);
  assert.equal(installed.enabled, true);
  await cdp.waitFor(`document.querySelector('[data-plugin-view="agent-view"] iframe')`, 'MCP 插件视图进入运行界面');
  await cdp.waitFor(`(await import('/src/plugins/host.ts')).pluginHost.getView(${JSON.stringify(pluginId)}, 'agent-view')?.root?.text === 'MCP 插件已运行'`, 'MCP 插件 Worker 运行');
  assert.ok((await mcpCall('list_plugins')).some((plugin) => plugin.manifest.id === pluginId));
  assert.equal((await mcpCall('set_plugin_enabled', { pluginId, enabled: false })).enabled, false);
  await cdp.waitFor(`!document.querySelector('[data-plugin-view="agent-view"]')`, 'MCP 禁用后移除视图');
  await mcpCall('remove_plugin', { pluginId });
  assert.ok(!(await mcpCall('list_plugins')).some((plugin) => plugin.manifest.id === pluginId));

  mcpUi.plugins = false;
  mcpUi.vaults[active.vault.id].write = false;
  await cdp.evaluate(`(async () => {
    const { vaultApi } = await import('/src/lib/vaultApi.ts');
    await vaultApi.saveMcpConfig({ enabled: true, plugins: false, vaults: ${JSON.stringify(mcpUi.vaults)} });
  })()`);
  assert.match((await mcpRaw('list_plugins')).content[0].text, /mcp-plugins-denied/);
  const denied = await mcpRaw('apply_document_patch', {
    vaultId: active.vault.id,
    documentId: targetId,
    content: '越权内容',
    baseRevision: 1,
    operationId: `mcp:denied-target-${suffix}`,
  });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /mcp-vault-write-denied/);
} finally {
  await mcpClient.close();
}

await cdp.evaluate(`(async () => {
  const { vaultApi } = await import('/src/lib/vaultApi.ts');
  await vaultApi.pluginImport(${JSON.stringify(syncProviderPackage)});
})()`);
await clickText(cdp, '.settings-nav-item', '同步');
await cdp.waitFor("document.querySelector('[aria-label=\"同步方式\"]')", '当前 Vault 同步设置');
await click(cdp, '[aria-label="同步方式"]');
await clickText(cdp, '.animated-select-option', 'WebDAV');
await cdp.waitFor("document.querySelector('input[placeholder=\"https://notes.example.com/dav/\"]')", 'WebDAV 地址字段');
assert.equal(await cdp.evaluate("document.body.textContent.includes('设备名称')"), false);
assert.equal(await cdp.evaluate("document.body.textContent.includes('配对码')"), false);
await click(cdp, '[aria-label="同步方式"]');
await clickText(cdp, '.animated-select-option', '本地日志同步');
await cdp.waitFor("document.querySelector('[data-plugin-view=\"sync-settings\"] iframe')", '同步插件设置视图');
await clickText(cdp, '.sync-actions button', '保存同步设置');
await cdp.waitFor(`(await import('/src/lib/vaultApi.ts')).vaultApi.syncProfile(${JSON.stringify(active.vault.id)}).then((view) => view.profile.mode === 'plugin' && view.profile.providerId === 'plugin:local-sync-provider:local-log')`, '保存插件同步配置');
await clickText(cdp, '.sync-actions button', '测试连接');
await cdp.waitFor("document.querySelector('.sync-test-result.is-success')?.textContent.includes('插件连接测试通过')", '插件连接测试');
const providerCount = await cdp.evaluate(`(async () => (await import('/src/lib/vaultApi.ts')).vaultApi.pluginStorageGet('local-sync-provider', ${JSON.stringify(`${active.vault.id}:count`)}))()`);
await clickText(cdp, '.sync-state-card button', '立即同步');
await cdp.waitFor(`(await import('/src/lib/vaultApi.ts')).vaultApi.pluginStorageGet('local-sync-provider', ${JSON.stringify(`${active.vault.id}:count`)}).then((value) => Number(value) > Number(${JSON.stringify(providerCount ?? 0)}))`, '插件同步执行与状态回传');
const providerState = await cdp.evaluate(`(async () => (await import('/src/lib/vaultApi.ts')).vaultApi.syncProfile(${JSON.stringify(active.vault.id)}))()`);
assert.equal(providerState.state.status, 'synced');
assert.equal(providerState.state.pending, 0);

assert.deepEqual(cdp.errors, []);
console.log('真实 Tauri、MCP 与同步插件验收通过：启动器、仓库恢复、编辑保存、搜索、切换器、低负载、本地插件、外部笔记工具、历史来源、插件创作安装、同步设置、Worker 提供者、权限撤销均正常。');
await cdp.call('Runtime.evaluate', {
  expression: `import('/node_modules/@tauri-apps/api/window.js').then(({ getCurrentWindow }) => getCurrentWindow().destroy())`,
  awaitPromise: false,
});
await wait(200);
cdp.socket.close();
