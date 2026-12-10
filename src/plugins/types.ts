export interface ThemeContribution {
  id: string;
  label: string;
  tokens: Record<'light' | 'dark', Record<string, string>>;
  /** 语义部件的造型声明，键是 `部件`、`部件:变体`、`部件:状态` 或 `部件:变体:状态`。 */
  slots?: Record<string, Record<string, string>>;
  /** 是否允许改变盒尺寸的属性与令牌。 */
  allowBoxSize?: boolean;
  /** 主题申请的运行时光效；未声明的开关一律关闭。 */
  effects?: { pointerLight?: boolean };
}

export interface CommandContribution {
  id: string;
  title: string;
  description: string;
  defaultBinding?: string | null;
}

export interface ViewContribution {
  id: string;
  title: string;
  slot: 'rightPanel' | 'syncSettings';
}

export interface SyncProviderContribution {
  id: string;
  label: string;
  description: string;
  settingsView: string;
}

export type PluginPermission = 'documents:read' | 'documents:write' | 'storage' | 'sync:manage';
export type PluginEventName = 'document.changed' | 'vault.changed';

export interface PluginManifest {
  apiVersion: 1;
  id: string;
  name: string;
  version: string;
  minAppVersion: string;
  description: string;
  main?: string | null;
  permissions: PluginPermission[];
  networkDomains: string[];
  themes: ThemeContribution[];
  commands: CommandContribution[];
  views: ViewContribution[];
  syncProviders: SyncProviderContribution[];
  events: PluginEventName[];
}

export interface InstalledPlugin {
  manifest: PluginManifest;
  enabled: boolean;
  installedAt: string;
}

export type ViewNode =
  | { type: 'text'; text: string; muted?: boolean }
  | { type: 'heading'; text: string }
  | { type: 'button'; id: string; label: string; disabled?: boolean }
  | { type: 'input'; id: string; value: string; placeholder?: string }
  | { type: 'row' | 'column'; children: ViewNode[] };

export interface ViewEvent {
  viewId: string;
  action: 'click' | 'input';
  id: string;
  value?: string;
}
