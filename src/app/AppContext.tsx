import { createContext, useContext } from 'react';
import type { CommandRuntime } from '../commands/registry';
import type { AppSettings, SettingsSection } from '../settings/model';
import type { ActiveVault, DeviceSession, LauncherNotice } from '../types';

/** 动效强度：always 表示始终减少动态效果，never 表示完整动效，user 表示跟随系统设置。 */
export type MotionLevel = 'always' | 'never' | 'user';

/** 当前挂载的界面（启动器或单仓库工作区）向启动根组件登记的命令运行环境。 */
export type SurfaceRuntime = Omit<CommandRuntime, 'reportError'>;

export interface AppContextValue {
  settings: AppSettings;
  updateSettings: (recipe: (current: AppSettings) => AppSettings) => void;
  session: DeviceSession;
  refreshSession: () => Promise<DeviceSession>;
  active: ActiveVault | null;
  adopt: (active: ActiveVault) => void;
  /** 当前仓库的界面资源已释放而切换没有完成时，重新读取当前仓库并重新挂载界面。 */
  reactivate: () => Promise<void>;
  showLauncher: () => void;
  /** 启动时目标仓库无法打开的原因，由启动器展示并提供恢复操作。 */
  launcherNotice: LauncherNotice | null;
  clearLauncherNotice: () => void;
  ready: () => void;
  registerRuntime: (runtime: SurfaceRuntime | null) => void;
  settingsOpen: boolean;
  /** 打开设置时直接进入的分类；为空时进入编辑器分类。 */
  settingsSection: SettingsSection | null;
  openSettings: (section?: SettingsSection) => void;
  closeSettings: () => void;
  migrationOpen: boolean;
  openMigration: () => void;
  closeMigration: () => void;
  legacyAvailable: boolean;
  setLegacyAvailable: (available: boolean) => void;
  motion: MotionLevel;
  /** 当前是否应当关闭界面动效：设置要求减少动态效果，或跟随系统且系统要求减少。 */
  motionDisabled: boolean;
  dark: boolean;
  /** 当前实际应用的主题；设置引用已经注销的主题时回退到内置默认主题。 */
  accent: string;
}

export const AppContext = createContext<AppContextValue | null>(null);

export function useApp(): AppContextValue {
  const value = useContext(AppContext);
  if (!value) throw new Error('界面必须渲染在应用上下文之中。');
  return value;
}
