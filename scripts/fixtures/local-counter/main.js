let count = 0;

async function restore() {
  count = Number(await moni.call('storage.get', { key: 'count' })) || 0;
}

async function render() {
  return {
    type: 'column',
    children: [
      { type: 'heading', text: '本地插件已运行' },
      { type: 'text', text: `当前计数：${count}` },
      { type: 'button', id: 'increment', label: '在视图中加一' }
    ]
  };
}

async function increment() {
  count += 1;
  await moni.call('storage.set', { key: 'count', value: count });
  await moni.call('notify', { message: `插件计数已更新为 ${count}` });
}

moni.command('increment', increment);

moni.command('denied-read', async () => {
  try {
    await moni.call('document.read', { vaultId: 'current', documentId: 'any' });
    throw new Error('未授权读取意外成功');
  } catch (error) {
    await moni.call('storage.set', { key: 'permission-error', value: error.message });
  }
});

moni.view('counter', {
  render,
  event: async (event) => {
    if (event.action === 'click' && event.id === 'increment') {
      await increment();
    }
  }
});

await restore();
