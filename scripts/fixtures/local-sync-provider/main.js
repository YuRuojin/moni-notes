async function readVault(vaultId) {
  const vault = await moni.call('sync.vault', { vaultId });
  const first = vault.nodes.find((node) => node.kind === 'note');
  if (!first) throw new Error('同步插件没有找到可读取的笔记。');
  const document = await moni.call('sync.readDocument', { vaultId, documentId: first.id });
  if (typeof document.content !== 'string') throw new Error('同步插件读取正文失败。');
  return vault;
}

moni.syncProvider('local-log', {
  test: async ({ vaultId }) => {
    const vault = await readVault(vaultId);
    return { documents: vault.nodes.length };
  },
  sync: async ({ vaultId }) => {
    await readVault(vaultId);
    const key = `${vaultId}:count`;
    const count = Number(await moni.call('storage.get', { key })) || 0;
    await moni.call('storage.set', { key, value: count + 1 });
    return { status: 'synced', message: null, pending: 0, conflicts: 0 };
  }
});

moni.view('sync-settings', {
  render: async () => ({
    type: 'column',
    children: [
      { type: 'heading', text: '本地日志同步' },
      { type: 'text', text: '每次同步读取仓库并记录次数。', muted: true }
    ]
  })
});
