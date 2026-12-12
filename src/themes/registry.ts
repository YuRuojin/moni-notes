import { compileSlotStylesheet, validateThemeManifest, type ThemeMode, type ThemeTokens, type ValidatedTheme } from '@moni-notes/theme-sdk';
import { slotSelectors } from './adapter';
import { coreThemeTokens } from './builtins';
import type { ThemePlugin } from './types';

const plugins = new Map<string, ValidatedTheme>();
const listeners = new Set<() => void>();
const appliedTokens = new Set<string>();
let registryVersion = 0;
let appliedThemeId: string | null = null;
let appliedStyle: HTMLStyleElement | null = null;

const lowPowerTokens: ThemeTokens = {
  '--moni-panel-backdrop': 'none',
  '--moni-header-backdrop': 'none',
  '--moni-glass-backdrop': 'none',
  '--moni-glass-backdrop-control': 'none',
  '--moni-glass-rim-backdrop': 'none',
};

function resolveTokens(theme: ValidatedTheme, mode: ThemeMode, lowPower: boolean): ThemeTokens {
  return { ...coreThemeTokens[mode], ...theme.tokens[mode], ...(lowPower ? lowPowerTokens : {}) };
}

/**
 * 部件声明编译成限定在主题标识之下的样式表，追加在文档末尾，主题之间互不影响。
 * 切换主题时移除上一张样式表；主题没有部件声明时不留下样式表。
 */
function applyStylesheet(theme: ValidatedTheme) {
  const css = compileSlotStylesheet(theme, slotSelectors);
  if (appliedStyle && appliedStyle.dataset.themeId !== theme.id) {
    appliedStyle.remove();
    appliedStyle = null;
  }
  if (!css) {
    appliedStyle?.remove();
    appliedStyle = null;
    return;
  }
  if (!appliedStyle) {
    appliedStyle = document.createElement('style');
    appliedStyle.dataset.themeId = theme.id;
    document.head.append(appliedStyle);
  }
  appliedStyle.textContent = css;
}

export function registerTheme(plugin: ThemePlugin) {
  const theme = validateThemeManifest(plugin, { base: coreThemeTokens });
  if (plugins.has(theme.id)) throw new Error(`主题标识已注册：${theme.id}`);
  plugins.set(theme.id, theme);
  registryVersion += 1;
  listeners.forEach((listener) => listener());
}

export function unregisterTheme(themeId: string) {
  if (!plugins.delete(themeId)) return;
  if (appliedThemeId === themeId) {
    appliedStyle?.remove();
    appliedStyle = null;
    appliedThemeId = null;
    delete document.documentElement.dataset.light;
  }
  registryVersion += 1;
  listeners.forEach((listener) => listener());
}

export function listThemes() {
  return [...plugins.values()];
}

export function resolveThemeTokens(themeId: string, mode: ThemeMode, lowPower = document.documentElement.dataset.lowPower === 'on') {
  const theme = plugins.get(themeId);
  if (!theme) throw new Error(`主题尚未注册：${themeId}`);
  return resolveTokens(theme, mode, lowPower);
}

export function applyTheme(themeId: string, mode: ThemeMode, lowPower = document.documentElement.dataset.lowPower === 'on') {
  const theme = plugins.get(themeId);
  if (!theme) throw new Error(`主题尚未注册：${themeId}`);
  const tokens = resolveTokens(theme, mode, lowPower);
  const root = document.documentElement;
  const nextTokens = new Set(Object.keys(tokens));
  appliedTokens.forEach((name) => {
    if (!nextTokens.has(name)) root.style.removeProperty(name);
  });
  // 令牌以 important 优先级写入：组件库在 :root 里用 !important 固定了字体等令牌，普通内联声明压不过它
  for (const [name, value] of Object.entries(tokens) as [string, string][]) root.style.setProperty(name, value, 'important');
  appliedTokens.clear();
  nextTokens.forEach((name) => appliedTokens.add(name));
  applyStylesheet(theme);
  appliedThemeId = themeId;
  root.dataset.theme = mode;
  root.dataset.accent = themeId;
  // 光效图层只对声明它的主题生效：样式表与指针跟踪都读这个标记
  if (theme.effects.pointerLight) root.dataset.light = 'on';
  else delete root.dataset.light;
  root.style.colorScheme = mode;
}

export function subscribeThemeRegistry(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getThemeRegistryVersion() {
  return registryVersion;
}
