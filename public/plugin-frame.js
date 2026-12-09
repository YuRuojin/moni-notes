(() => {
  'use strict';
  const host = document.getElementById('plugin-view');
  if (!host) throw new Error('插件视图根节点不存在。');

  function text(value) {
    if (typeof value !== 'string') throw new Error('插件视图文本无效。');
    return value;
  }

  function renderNode(node) {
    if (!node || typeof node !== 'object') throw new Error('插件视图节点无效。');
    if (node.type === 'text' || node.type === 'heading') {
      const element = document.createElement(node.type === 'heading' ? 'h3' : 'p');
      element.textContent = text(node.text);
      if (node.muted === true) element.className = 'is-muted';
      return element;
    }
    if (node.type === 'button') {
      const element = document.createElement('button');
      element.type = 'button';
      element.textContent = text(node.label);
      element.disabled = node.disabled === true;
      element.addEventListener('click', () => {
        parent.postMessage({ kind: 'view-event', event: { viewId: host.dataset.viewId, action: 'click', id: text(node.id) } }, '*');
      });
      return element;
    }
    if (node.type === 'input') {
      const element = document.createElement('input');
      element.value = text(node.value);
      element.placeholder = typeof node.placeholder === 'string' ? node.placeholder : '';
      element.addEventListener('input', () => {
        parent.postMessage({ kind: 'view-event', event: { viewId: host.dataset.viewId, action: 'input', id: text(node.id), value: element.value } }, '*');
      });
      return element;
    }
    if (node.type === 'row' || node.type === 'column') {
      if (!Array.isArray(node.children)) throw new Error('插件视图布局节点无效。');
      const element = document.createElement('div');
      element.className = node.type === 'row' ? 'plugin-row' : 'plugin-column';
      for (const child of node.children) element.appendChild(renderNode(child));
      return element;
    }
    throw new Error('插件使用了不支持的视图节点。');
  }

  window.addEventListener('message', (event) => {
    if (event.source !== parent) return;
    const message = event.data;
    if (!message || message.kind !== 'render') return;
    host.dataset.viewId = text(message.viewId);
    const tokens = message.tokens && typeof message.tokens === 'object' ? message.tokens : {};
    for (const [name, value] of Object.entries(tokens)) {
      if (/^--(?:animal|moni)-[a-z0-9-]+$/.test(name) && typeof value === 'string') {
        document.documentElement.style.setProperty(name, value);
      }
    }
    host.replaceChildren();
    if (message.root !== null) host.appendChild(renderNode(message.root));
  });
})();
