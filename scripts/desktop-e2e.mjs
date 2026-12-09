import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const work = fileURLToPath(new URL('../.scratch/', import.meta.url));
const pluginPackage = fileURLToPath(new URL('./fixtures/local-counter/', import.meta.url));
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

const cdp = await connect();
await cdp.open();
const needsVault = await evaluateBool(cdp, "document.querySelector('.launcher-shell')");
if (needsVault) {
  const vaultName = `桌面验收-${Date.now()}`;
  const parent = work;
  await cdp.evaluate(`(async () => {
    const { vaultApi } = await import('/src/lib/vaultApi.ts');
    await vaultApi.createVault(${JSON.stringify(parent)}, ${JSON.stringify(vaultName)}, 'personal', true);
  })()`);
  await cdp.evaluate('window.location.reload()');
}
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
await click(cdp, '.plugin-card [role="switch"]');
await cdp.waitFor("!document.querySelector('[data-plugin-view=\"counter\"]')", '禁用后移除插件视图');
assert.equal(await cdp.evaluate(`(async () => (await import('/src/themes/index.ts')).listThemes().some((theme) => theme.id === 'local-counter:ocean'))()`), false);
await click(cdp, '.plugin-card [role="switch"]');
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
await cdp.waitFor("!document.querySelector('.plugin-card[data-plugin-id=\"local-counter\"]') && !document.querySelector('[data-plugin-view=\"counter\"]')", '卸载插件并移除运行时');

assert.deepEqual(cdp.errors, []);
console.log('真实 Tauri 验收通过：启动器、仓库恢复、编辑保存、搜索、切换器、低负载、本地插件导入、Worker 命令、权限拒绝、sandbox 视图、主题、启停均正常。');
await cdp.call('Runtime.evaluate', {
  expression: `import('/node_modules/@tauri-apps/api/window.js').then(({ getCurrentWindow }) => getCurrentWindow().destroy())`,
  awaitPromise: false,
});
await wait(200);
cdp.socket.close();
