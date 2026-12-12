import { Component, Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { AppContext, type AppContextValue, type MotionLevel, type SurfaceRuntime } from './app/AppContext';
import { commandBus, type CommandContext, type CommandId } from './commands/registry';
import { installShortcutDispatcher } from './commands/shortcuts';
import { markStage, readBootConfig, reportStage, splash, type SplashAction } from './lib/boot';
import { hasLegacyPrototype } from './lib/legacyPrototype';
import { showNotice } from './lib/notify';
import { CommandFailure, failureCode, failureMessage, onPluginsChanged, onSessionChanged, vaultApi } from './lib/vaultApi';
import { pluginHost } from './plugins/host';
import { defaultSettings, isBackgroundPatternEnabled, normalizeSettings, type AppSettings, type SettingsSection } from './settings/model';
import { applyTheme, getThemeRegistryVersion, listThemes, subscribeThemeRegistry } from './themes';
import type { ActiveVault, BootSnapshot, DeviceSession } from './types';

const VaultLauncher = lazy(() => import('./app/VaultLauncher'));
const VaultWorkspace = lazy(() => import('./app/VaultWorkspace'));

interface BootFailure {
  code: string;
  message: string;
}

interface Booted {
  snapshot: BootSnapshot;
  settings: AppSettings;
}

/** 每次采用仓库都会推进序号，同一仓库重新激活时界面也会重新挂载并重新读取界面会话。 */
interface SurfaceState {
  active: ActiveVault;
  generation: number;
}

const failureStages: Record<string, string> = {
  'session-corrupt': '设备会话无法读取',
  'settings-corrupt': '应用设置无法读取',
};

function reload() {
  window.location.reload();
}

async function runBoot(requestedVault: string | null): Promise<Booted> {
  performance.mark('moni:boot-start');
  const snapshot = await vaultApi.sessionBoot(requestedVault);
  let settings: AppSettings;
  try {
    settings = normalizeSettings(snapshot.settings);
  } catch (error) {
    throw new CommandFailure('settings-corrupt', failureMessage(error), undefined);
  }
  return { snapshot, settings };
}

function recoveryActions(code: string, retry: () => void): SplashAction[] {
  const reloadAction: SplashAction = { label: '重新加载', run: reload };
  const retryAction: SplashAction = { label: '重试', run: retry };
  if (code === 'session-corrupt') {
    return [
      {
        label: '恢复默认会话',
        run: () => {
          void vaultApi.sessionResetAfterBackup()
            .then((path) => {
              showNotice(`损坏的设备会话已保留在 ${path}，最近列表从空白开始。`);
              retry();
            })
            .catch((error: unknown) => splash.fail('恢复设备会话失败', failureMessage(error), [retryAction, reloadAction]));
        },
      },
      reloadAction,
    ];
  }
  if (code === 'settings-corrupt') {
    return [
      {
        label: '恢复默认设置',
        run: () => {
          void vaultApi.resetSettingsAfterBackup(defaultSettings)
            .then((path) => {
              showNotice(`损坏的设置文件已保留在 ${path}，设置从默认值开始。`);
              retry();
            })
            .catch((error: unknown) => splash.fail('恢复应用设置失败', failureMessage(error), [retryAction, reloadAction]));
        },
      },
      reloadAction,
    ];
  }
  return [retryAction, reloadAction];
}

/** 设置中的主题标识必须已经注册，否则回到默认主题。 */
function resolveAccent(accent: string) {
  return listThemes().some((theme) => theme.id === accent) ? accent : defaultSettings.appearance.accent;
}

/** 界面模块加载失败或渲染抛出异常时接管：开屏界面还在时在原地报告，之后显示应用内提示。 */
class SurfaceBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: Error) {
    if (document.getElementById('moni-splash')) {
      splash.fail('界面加载或渲染失败', `${error.message}\n重新加载后问题持续出现时，请查看启动记录。`, [{ label: '重新加载', run: reload }]);
    }
  }

  render() {
    if (!this.state.error) return this.props.children;
    if (document.getElementById('moni-splash')) return null;
    return (
      <div className="moni-fatal" role="alert">
        <strong>界面运行遇到问题</strong>
        <p>{this.state.error.message}</p>
        <button type="button" onClick={reload}>重新加载</button>
      </div>
    );
  }
}

export default function App() {
  const [attempt, setAttempt] = useState(0);
  const [failure, setFailure] = useState<BootFailure | null>(null);
  const [booted, setBooted] = useState<Booted | null>(null);
  const [session, setSession] = useState<DeviceSession | null>(null);
  const [surface, setSurface] = useState<SurfaceState | null>(null);
  const active = surface?.active ?? null;
  const activeRef = useRef<ActiveVault | null>(null);
  activeRef.current = active;
  const [launcherNotice, setLauncherNotice] = useState<Booted['snapshot']['launcher']>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection | null>(null);
  const [migrationOpen, setMigrationOpen] = useState(false);
  const [legacyAvailable, setLegacyAvailable] = useState(() => hasLegacyPrototype());
  const [systemDark, setSystemDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches);
  const [systemReduced, setSystemReduced] = useState(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const surfaceRef = useRef<SurfaceRuntime | null>(null);
  const replacedRef = useRef(false);
  const savedSettingsRef = useRef<string | null>(null);
  const themeRegistryVersion = useSyncExternalStore(subscribeThemeRegistry, getThemeRegistryVersion);
  const settings = booted?.settings ?? null;

  // 重试之前让核心重新从磁盘读取设备会话与设置，用户修复文件之后重试才能成功
  const retry = useCallback(() => {
    void vaultApi.retryBoot()
      .then(() => {
        splash.clearFailure();
        setFailure(null);
        setBooted(null);
        setAttempt((current) => current + 1);
      })
      .catch((error: unknown) => splash.fail('重试失败', failureMessage(error), [{ label: '重试', run: retry }, { label: '重新加载', run: reload }]));
  }, []);

  useEffect(() => {
    let alive = true;
    const fail = (error: unknown) => {
      if (!alive) return;
      setFailure({ code: failureCode(error), message: failureMessage(error) });
    };
    let requested: string | null;
    try {
      requested = readBootConfig().vaultId;
    } catch (error) {
      fail(error);
      return () => {
        alive = false;
      };
    }
    void runBoot(requested)
      .then((result) => {
        if (!alive) return;
        markStage('device-session-restored');
        savedSettingsRef.current = JSON.stringify(result.settings);
        setSession(result.snapshot.session);
        setSurface(result.snapshot.active ? { active: result.snapshot.active, generation: 0 } : null);
        setLauncherNotice(result.snapshot.launcher);
        setBooted(result);
      })
      .catch(fail);
    return () => {
      alive = false;
    };
  }, [attempt]);

  useEffect(() => {
    if (!failure) return;
    splash.fail(failureStages[failure.code] ?? '设备会话恢复失败', failure.message, recoveryActions(failure.code, retry));
  }, [failure, retry]);

  useEffect(() => {
    const dark = window.matchMedia('(prefers-color-scheme: dark)');
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => {
      setSystemDark(dark.matches);
      setSystemReduced(reduced.matches);
    };
    dark.addEventListener('change', update);
    reduced.addEventListener('change', update);
    return () => {
      dark.removeEventListener('change', update);
      reduced.removeEventListener('change', update);
    };
  }, []);

  const appearance = settings?.appearance ?? null;
  const dark = appearance ? appearance.theme === 'dark' || (appearance.theme === 'system' && systemDark) : false;
  const accent = appearance ? resolveAccent(appearance.accent) : defaultSettings.appearance.accent;
  const motion: MotionLevel = settings
    ? settings.appearance.lowPowerMode || settings.appearance.motion === 'reduced'
      ? 'always'
      : settings.appearance.motion === 'full'
        ? 'never'
        : 'user'
    : 'always';
  const motionDisabled = motion === 'always' || (motion === 'user' && systemReduced);
  const settingsReady = settings !== null;
  const lowPowerMode = settings?.appearance.lowPowerMode ?? false;

  // 主题、明暗或低负载模式变化时重新解析令牌，其余外观设置不重复写主题样式
  useEffect(() => {
    if (settingsReady) applyTheme(accent, dark ? 'dark' : 'light', lowPowerMode);
  }, [settingsReady, accent, dark, lowPowerMode, themeRegistryVersion]);

  useEffect(() => {
    if (!settings) return;
    document.documentElement.dataset.density = settings.appearance.density;
    document.documentElement.dataset.pattern = isBackgroundPatternEnabled(settings.appearance, accent) && !settings.appearance.lowPowerMode ? 'on' : 'off';
    // 低负载模式暂停装饰背景：壁纸与背景滤镜交给样式表按这个标记关闭
    document.documentElement.dataset.lowPower = settings.appearance.lowPowerMode ? 'on' : 'off';
    // 减弱时标记为 reduced；应用内明确选择“完整动效”时标记为 full，覆盖系统偏好
    if (motionDisabled) document.documentElement.dataset.motion = 'reduced';
    else if (motion === 'never') document.documentElement.dataset.motion = 'full';
    else delete document.documentElement.dataset.motion;
  }, [settings, motionDisabled, motion, accent]);

  useEffect(() => {
    if (!settings) return;
    const text = JSON.stringify(settings);
    if (text === savedSettingsRef.current) return;
    const timer = window.setTimeout(() => {
      void vaultApi.saveSettings(settings)
        .then(() => {
          savedSettingsRef.current = text;
        })
        .catch((error: unknown) => showNotice(`设置无法保存：${failureMessage(error)}`, 'error'));
    }, 300);
    return () => window.clearTimeout(timer);
  }, [settings]);

  useEffect(() => {
    if (!settings) return () => undefined;
    return installShortcutDispatcher(settings);
  }, [settings]);

  const openSettings = useCallback((section?: SettingsSection) => {
    setSettingsSection(section ?? null);
    setSettingsOpen(true);
  }, []);

  useEffect(() => {
    pluginHost.setActiveVault(active?.vault.id ?? null);
  }, [active]);

  const initialized = booted !== null;
  useEffect(() => {
    if (!initialized) return;
    void pluginHost.sync().catch((error: unknown) => showNotice(`插件无法加载：${failureMessage(error)}`, 'error'));
    let alive = true;
    let stopPlugins: (() => void) | undefined;
    let stopVaultEvents: (() => void) | undefined;
    void onPluginsChanged(() => {
      void pluginHost.sync().catch((error: unknown) => showNotice(`插件状态无法刷新：${failureMessage(error)}`, 'error'));
    }).then((stop) => {
      if (alive) stopPlugins = stop;
      else stop();
    });
    void pluginHost.installEvents().then((stop) => {
      if (alive) stopVaultEvents = stop;
      else stop();
    });
    return () => {
      alive = false;
      stopPlugins?.();
      stopVaultEvents?.();
    };
  }, [initialized]);

  useEffect(() => {
    commandBus.setRuntime({
      async execute(id: CommandId, context: CommandContext) {
        if (id === 'settings.open') {
          openSettings();
          return;
        }
        if (id === 'legacy.migrate') {
          setMigrationOpen(true);
          return;
        }
        if (pluginHost.canExecute(id)) {
          await pluginHost.execute(id, context);
          return;
        }
        const surface = surfaceRef.current;
        if (!surface) throw new Error('界面尚未就绪。');
        await surface.execute(id, context);
      },
      canExecute(id: CommandId, context: CommandContext) {
        if (id === 'settings.open') return true;
        if (id === 'legacy.migrate') return legacyAvailable;
        if (id.startsWith('plugin:')) return pluginHost.canExecute(id);
        return surfaceRef.current?.canExecute(id, context) ?? false;
      },
      isVisible(id: CommandId, context: CommandContext) {
        if (id === 'legacy.migrate') return legacyAvailable;
        if (id.startsWith('plugin:')) return pluginHost.canExecute(id);
        return surfaceRef.current?.isVisible(id, context) ?? true;
      },
      activateTarget(context: CommandContext) {
        surfaceRef.current?.activateTarget(context);
      },
      reportError(error: unknown) {
        showNotice(failureMessage(error), 'error');
      },
    });
  }, [legacyAvailable, openSettings]);

  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | undefined;
    void onSessionChanged(() => {
      void vaultApi.sessionList()
        .then((next) => {
          if (alive) setSession(next);
        })
        .catch((error: unknown) => showNotice(`无法刷新最近列表：${failureMessage(error)}`, 'error'));
    }).then((stop) => {
      if (alive) unlisten = stop;
      else stop();
    });
    return () => {
      alive = false;
      unlisten?.();
    };
  }, []);

  const refreshSession = useCallback(async () => {
    const next = await vaultApi.sessionList();
    setSession(next);
    return next;
  }, []);

  const ready = useCallback(() => {
    if (replacedRef.current) return;
    replacedRef.current = true;
    splash.replace();
    reportStage('splash-replaced');
    // 真实界面在下一帧第一次绘制，这一帧的时刻是用户看到界面的时刻
    requestAnimationFrame(() => reportStage('surface-frame'));
    // 界面可以操作之后才启动非活动仓库的后台同步，避免它与首屏争用资源
    void vaultApi.startSyncScheduler().catch((error: unknown) => showNotice(`后台同步无法启动：${failureMessage(error)}`, 'error'));
  }, []);

  const registerRuntime = useCallback((runtime: SurfaceRuntime | null) => {
    surfaceRef.current = runtime;
  }, []);

  const adopt = useCallback((next: ActiveVault) => {
    setSurface((current) => ({ active: next, generation: (current?.generation ?? 0) + 1 }));
    void vaultApi.sessionList().then(setSession).catch((error: unknown) => showNotice(`无法刷新最近列表：${failureMessage(error)}`, 'error'));
  }, []);

  /** 当前仓库的界面资源已经释放、切换却没有完成时，重新读取当前仓库并重新挂载界面。 */
  const reactivate = useCallback(async () => {
    const current = activeRef.current;
    if (!current) return;
    try {
      adopt(await vaultApi.switchVault(current.vault.id));
    } catch (error) {
      showNotice(`无法恢复当前仓库：${failureMessage(error)}`, 'error');
      setSurface(null);
    }
  }, [adopt]);

  const showLauncher = useCallback(() => setSurface(null), []);

  const context = useMemo<AppContextValue>(() => ({
    settings: settings ?? defaultSettings,
    updateSettings: (recipe) => setBooted((current) => {
      if (!current) return current;
      return { ...current, settings: recipe(current.settings) };
    }),
    session: session ?? { version: 3, recentVaults: [], lastActiveVaultId: null, windowVaults: {}, vaultSessions: {}, legacyTargets: {} },
    refreshSession,
    active,
    adopt,
    reactivate,
    showLauncher,
    launcherNotice,
    clearLauncherNotice: () => setLauncherNotice(null),
    ready,
    registerRuntime,
    settingsOpen,
    settingsSection,
    openSettings,
    closeSettings: () => setSettingsOpen(false),
    migrationOpen,
    openMigration: () => setMigrationOpen(true),
    closeMigration: () => setMigrationOpen(false),
    legacyAvailable,
    setLegacyAvailable,
    motion,
    motionDisabled,
    dark,
    accent,
  }), [settings, session, refreshSession, active, adopt, reactivate, showLauncher, launcherNotice, ready, registerRuntime, settingsOpen, settingsSection, openSettings, migrationOpen, legacyAvailable, motion, motionDisabled, dark, accent]);

  if (!booted) return null;

  return (
    <AppContext.Provider value={context}>
      <SurfaceBoundary>
        <Suspense fallback={null}>
          {active && surface ? <VaultWorkspace key={`${active.vault.id}:${surface.generation}`} /> : <VaultLauncher key="launcher" />}
        </Suspense>
      </SurfaceBoundary>
    </AppContext.Provider>
  );
}
