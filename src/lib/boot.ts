import { vaultApi } from './vaultApi';

export interface MoniBootConfig {
  windowLabel: string;
  vaultId: string | null;
  theme: 'light' | 'dark';
  accent: string;
  motion: 'system' | 'full' | 'reduced';
  lowPower: boolean;
  build: 'dev' | 'release';
  platform: string;
}

export type BootStage =
  | 'static-visible'
  | 'device-session-restored'
  | 'directory-browsable'
  | 'document-editable'
  | 'background-verified'
  | 'splash-replaced'
  /** 真实界面第一次参与绘制的动画帧：开屏界面替换之后的下一帧。 */
  | 'surface-frame';

export interface SplashAction {
  label: string;
  run: () => void;
}

interface SplashController {
  replace(): void;
  fail(stage: string, message: string, actions?: SplashAction[]): void;
  /** 隐藏失败提示，恢复开屏动画，供重试使用。 */
  clearFailure(): void;
}

declare global {
  interface Window {
    __MONI_BOOT__?: MoniBootConfig;
    moniSplash?: SplashController;
  }
}

export function readBootConfig(): MoniBootConfig {
  const config = window.__MONI_BOOT__;
  if (!config) throw new Error('页面没有收到启动配置，请在 Moni Notes 桌面客户端中打开。');
  return config;
}

export const splash: SplashController = {
  replace() {
    window.moniSplash?.replace();
  },
  fail(stage, message, actions) {
    window.moniSplash?.fail(stage, message, actions);
  },
  clearFailure() {
    window.moniSplash?.clearFailure();
  },
};

const reported = new Set<BootStage>();

/** 把启动阶段追加到 Rust 的启动记录，并注明来自哪个窗口。记录失败只影响诊断数据，在控制台报告后继续启动。 */
export function reportStage(stage: BootStage, detail?: Record<string, unknown>) {
  void vaultApi.startupStage(stage, { window: window.__MONI_BOOT__?.windowLabel ?? 'unknown', ...detail }).catch((error: unknown) => {
    console.error(`无法记录启动阶段 ${stage}`, error);
  });
}

/** 记录一个启动阶段：写入 Performance 测量时间线，并交给 Rust 追加到当天的启动记录。同一个阶段只记录一次。 */
export function markStage(stage: BootStage, detail?: Record<string, unknown>) {
  if (reported.has(stage)) return;
  reported.add(stage);
  performance.mark(`moni:${stage}`);
  reportStage(stage, detail);
}

export function measureStartup(from: BootStage, to: BootStage) {
  const start = performance.getEntriesByName(`moni:${from}`, 'mark')[0];
  const end = performance.getEntriesByName(`moni:${to}`, 'mark')[0];
  if (!start || !end) throw new Error(`启动阶段尚未记录：${start ? to : from}`);
  return end.startTime - start.startTime;
}
