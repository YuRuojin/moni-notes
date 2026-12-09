import { useEffect, useState } from 'react';
import { Button, Switch } from 'animal-island-ui';
import { useApp } from '../app/AppContext';
import { copyText } from '../app/commonCommands';
import { failureMessage, vaultApi } from '../lib/vaultApi';
import { showNotice } from '../lib/notify';
import type { McpConfig } from '../types';
import './McpSettings.css';

const installCommand = 'npx -y @moni-notes/mcp';

export function McpSettings() {
  const { session } = useApp();
  const [config, setConfig] = useState<McpConfig | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    void vaultApi.mcpConfig().then((value) => {
      if (active) setConfig(value);
    }).catch((reason: unknown) => {
      if (active) setError(failureMessage(reason));
    });
    return () => { active = false; };
  }, []);

  async function save(change: (current: McpConfig) => McpConfig) {
    if (!config) throw new Error('外部 Agent 配置尚未读取完成。');
    const draft = change(config);
    setConfig(draft);
    setSaving(true);
    setError('');
    try {
      setConfig(await vaultApi.saveMcpConfig({ enabled: draft.enabled, vaults: draft.vaults, plugins: draft.plugins }));
    } catch (reason) {
      setConfig(config);
      setError(failureMessage(reason));
    } finally {
      setSaving(false);
    }
  }

  function setVault(vaultId: string, permission: 'read' | 'write', value: boolean) {
    void save((current) => ({
      ...current,
      vaults: {
        ...current.vaults,
        [vaultId]: { ...current.vaults[vaultId], [permission]: value },
      },
    }));
  }

  if (!config) return <p className="settings-note">{error || '正在读取外部 Agent 配置……'}</p>;

  return (
    <div className="mcp-settings">
      <div className="setting-row">
        <div className="setting-copy">
          <div className="setting-title" id="mcp-enabled-label">允许外部 Agent 接入</div>
          <div className="setting-description">仅监听这台电脑的回环地址。应用不包含模型或 Agent 对话功能。</div>
        </div>
        <div className="setting-control"><Switch aria-labelledby="mcp-enabled-label" checked={config.enabled} disabled={saving} onChange={(enabled) => void save((current) => ({ ...current, enabled }))} /></div>
      </div>
      <div className="setting-row">
        <div className="setting-copy">
          <div className="setting-title" id="mcp-plugins-label">允许撰写和管理插件</div>
          <div className="setting-description">外部 Agent 可以提交插件包、安装、更新、启停和卸载插件。插件仍受 Worker、sandbox iframe 和自身清单权限约束。</div>
        </div>
        <div className="setting-control"><Switch aria-labelledby="mcp-plugins-label" checked={config.plugins} disabled={saving || !config.enabled} onChange={(plugins) => void save((current) => ({ ...current, plugins }))} /></div>
      </div>
      <section className="mcp-vault-grants" aria-label="Vault 授权">
        <strong>Vault 权限</strong>
        <p>每个 Vault 独立授权。写入权限不会自动开放其他 Vault，撤销后在下一次调用时生效。</p>
        {session.recentVaults.map((vault) => {
          const grant = config.vaults[vault.id] ?? { read: false, write: false };
          return (
            <div className="mcp-vault-grant" key={vault.id} data-vault-id={vault.id}>
              <div><strong>{vault.name}</strong><span title={vault.rootPath}>{vault.rootPath}</span></div>
              <label>读取<Switch aria-label={`读取 ${vault.name}`} checked={grant.read} disabled={saving || !config.enabled} onChange={(value) => setVault(vault.id, 'read', value)} /></label>
              <label>写入<Switch aria-label={`写入 ${vault.name}`} checked={grant.write} disabled={saving || !config.enabled} onChange={(value) => setVault(vault.id, 'write', value)} /></label>
            </div>
          );
        })}
      </section>
      <section className="mcp-connection">
        <strong>一条命令启动 MCP Server</strong>
        <p>保持 Moni Notes 运行，在支持 npm 的 Agent 宿主中使用此命令。程序自动读取本机连接配置，不需要在命令中填写令牌。</p>
        <div><code>{installCommand}</code><Button size="small" onClick={() => void copyText(installCommand).then(() => showNotice('MCP 接入命令已复制。'))}>复制命令</Button></div>
        <span>本地地址：{config.endpoint || '应用启动后生成'}</span>
      </section>
      {error ? <div className="mcp-settings-error" role="alert">{error}</div> : null}
    </div>
  );
}
