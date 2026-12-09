import { useCallback, useEffect, useState } from 'react';
import { Button, NoData, Switch } from 'animal-island-ui';
import { open } from '@tauri-apps/plugin-dialog';
import { FolderOpen, PackageOpen, Puzzle, Trash2 } from 'lucide-react';
import { failureMessage, onPluginsChanged, vaultApi } from '../lib/vaultApi';
import { showNotice } from '../lib/notify';
import { pluginHost } from './host';
import { useApp } from '../app/AppContext';
import type { InstalledPlugin } from './types';
import './PluginSettings.css';

const permissionLabels: Record<string, string> = {
  'documents:read': '读取当前仓库文档',
  'documents:write': '修改当前仓库文档',
  storage: '保存插件独立数据',
  'sync:manage': '同步已配置的仓库',
};

export function PluginSettings() {
  const { active } = useApp();
  const [plugins, setPlugins] = useState<InstalledPlugin[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [removing, setRemoving] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setPlugins(await vaultApi.pluginList());
      setError('');
    } catch (reason) {
      setError(failureMessage(reason));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    let alive = true;
    let unlisten: (() => void) | undefined;
    void onPluginsChanged(() => {
      if (alive) void refresh();
    }).then((stop) => {
      if (alive) unlisten = stop;
      else stop();
    });
    return () => {
      alive = false;
      unlisten?.();
    };
  }, [refresh]);

  async function run(id: string, action: () => Promise<unknown>) {
    setBusy(id);
    setError('');
    try {
      await action();
      await pluginHost.sync();
      await refresh();
    } catch (reason) {
      setError(failureMessage(reason));
    } finally {
      setBusy('');
    }
  }

  async function importDirectory() {
    const source = await open({ directory: true, multiple: false, title: '选择本地插件目录' });
    if (!source) return;
    await run('import', async () => {
      const plugin = await vaultApi.pluginImport(source);
      showNotice(`插件「${plugin.manifest.name}」已导入。`);
    });
  }

  async function importZip() {
    const source = await open({
      directory: false,
      multiple: false,
      title: '选择本地 ZIP 插件',
      filters: [{ name: 'Moni Notes 插件', extensions: ['zip'] }],
    });
    if (!source) return;
    await run('import', async () => {
      const plugin = await vaultApi.pluginImport(source);
      showNotice(`插件「${plugin.manifest.name}」已导入。`);
    });
  }

  return (
    <div className="plugin-settings">
      <div className="plugin-import-actions">
        <Button type="primary" icon={<PackageOpen size={16} />} disabled={Boolean(busy)} onClick={() => void importZip()}>导入 ZIP 插件</Button>
        <Button icon={<FolderOpen size={16} />} disabled={Boolean(busy)} onClick={() => void importDirectory()}>导入插件目录</Button>
      </div>
      <p className="plugin-settings-note">插件逻辑在独立 Worker 中运行，视图使用 sandbox iframe。禁用插件会撤销它的命令、主题和视图，不会修改仓库正文。</p>
      {error ? <div className="plugin-settings-error" role="alert">{error}</div> : null}
      {loading ? <p className="plugin-settings-note">正在读取本地插件……</p> : plugins.length === 0 ? (
        <NoData size="small" variant="simple" icon={<Puzzle size={36} />} title="还没有本地插件" description="导入包含 manifest.json 的目录或 ZIP 包。插件只获得清单中声明并经宿主支持的能力。" />
      ) : (
        <div className="plugin-list">
          {plugins.map((plugin) => {
            const manifest = plugin.manifest;
            const runtimeError = pluginHost.getError(manifest.id);
            return (
              <section className="plugin-card" key={manifest.id} data-plugin-id={manifest.id}>
                <div className="plugin-card-heading">
                  <div>
                    <strong>{manifest.name}</strong>
                    <span>{manifest.id} · v{manifest.version}</span>
                  </div>
                  <Switch
                    checked={plugin.enabled}
                    disabled={busy === manifest.id}
                    aria-label={`${plugin.enabled ? '禁用' : '启用'}${manifest.name}`}
                    onChange={(enabled) => void run(manifest.id, () => vaultApi.pluginSetEnabled(manifest.id, enabled))}
                  />
                </div>
                {manifest.description ? <p>{manifest.description}</p> : null}
                <div className="plugin-capabilities">
                  {manifest.permissions.length
                    ? manifest.permissions.map((permission) => <span key={permission}>{permissionLabels[permission] ?? permission}</span>)
                    : <span>不访问文档</span>}
                  {manifest.themes.length ? <span>{manifest.themes.length} 个主题</span> : null}
                  {manifest.commands.length ? <span>{manifest.commands.length} 个命令</span> : null}
                  {manifest.views.length ? <span>{manifest.views.length} 个视图</span> : null}
                  {manifest.syncProviders.length ? <span>{manifest.syncProviders.length} 种同步方式</span> : null}
                </div>
                {runtimeError ? <p className="plugin-runtime-error" role="alert">{runtimeError}</p> : null}
                {plugin.enabled && manifest.commands.length ? (
                  <div className="plugin-command-actions">
                    {manifest.commands.map((command) => (
                      <Button
                        key={command.id}
                        size="small"
                        disabled={Boolean(busy)}
                        onClick={() => void run(`${manifest.id}:${command.id}`, () => pluginHost.execute(
                          `plugin:${manifest.id}:${command.id}`,
                          { scope: 'global', vaultId: active?.vault.id },
                        ))}
                      >{command.title}</Button>
                    ))}
                  </div>
                ) : null}
                <div className="plugin-card-actions">
                  {removing === manifest.id ? (
                    <>
                      <span>确认卸载这个插件？</span>
                      <Button size="small" onClick={() => setRemoving(null)}>取消</Button>
                      <Button
                        size="small"
                        danger
                        disabled={busy === manifest.id}
                        onClick={() => void run(manifest.id, async () => {
                          await vaultApi.pluginRemove(manifest.id);
                          setRemoving(null);
                          showNotice(`插件「${manifest.name}」已卸载。`);
                        })}
                      >确认卸载</Button>
                    </>
                  ) : (
                    <Button size="small" type="text" danger icon={<Trash2 size={14} />} onClick={() => setRemoving(manifest.id)}>卸载</Button>
                  )}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
