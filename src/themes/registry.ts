import { coreThemeTokens } from './builtins';
import type { ThemeMode, ThemePlugin, ThemeTokenName, ThemeTokens } from './types';

const plugins = new Map<string, ThemePlugin>();
const listeners = new Set<() => void>();
const appliedTokens = new Set<string>();
let registryVersion = 0;

function parseHexColor(value: string) {
  const short = /^#([0-9a-f]{3})$/i.exec(value);
  const full = /^#([0-9a-f]{6})$/i.exec(value);
  if (short) return [...short[1]].map((channel) => Number.parseInt(`${channel}${channel}`, 16) / 255);
  if (full) return [0, 2, 4].map((offset) => Number.parseInt(full[1].slice(offset, offset + 2), 16) / 255);
  throw new Error(`提示气泡颜色必须使用十六进制格式，收到：${value}`);
}

function relativeLuminance(value: string) {
  const channels = parseHexColor(value).map((channel) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}

function contrastRatio(foreground: string, background: string) {
  const foregroundLuminance = relativeLuminance(foreground);
  const backgroundLuminance = relativeLuminance(background);
  return (Math.max(foregroundLuminance, backgroundLuminance) + 0.05) / (Math.min(foregroundLuminance, backgroundLuminance) + 0.05);
}

function resolveTokens(plugin: ThemePlugin, mode: ThemeMode): ThemeTokens {
  return { ...coreThemeTokens[mode], ...plugin.tokens[mode] };
}

function tooltipContrast(tokens: ThemeTokens) {
  const foreground = tokens['--moni-tooltip-text'];
  const background = tokens['--moni-tooltip-bg'];
  if (!foreground || !background) throw new Error('主题必须提供提示气泡的前景色与背景色。');
  return contrastRatio(foreground, background);
}

function assertReadableTooltip(plugin: ThemePlugin) {
  for (const mode of ['light', 'dark'] as const) {
    const ratio = tooltipContrast(resolveTokens(plugin, mode));
    if (ratio < 4.5) throw new Error(`主题「${plugin.label}」的${mode === 'light' ? '浅色' : '深色'}提示气泡对比度为 ${ratio.toFixed(2)}，必须达到 4.5。`);
  }
}

function validateTokens(tokens: ThemeTokens) {
  for (const [name, value] of Object.entries(tokens)) {
    if (!/^--(?:animal|moni)-[a-z0-9-]+$/.test(name)) throw new Error(`不支持的主题令牌：${name}`);
    if (typeof value !== 'string' || !value.trim()) throw new Error(`主题令牌 ${name} 必须包含非空字符串。`);
  }
}

export function registerTheme(plugin: ThemePlugin) {
  if (plugin.apiVersion !== 1) throw new Error(`主题「${plugin.id}」使用的 API 版本不受支持。`);
  if (!/^[a-z][a-z0-9-]*(?::[a-z][a-z0-9-]*)?$/.test(plugin.id)) throw new Error(`主题标识无效：${plugin.id}`);
  if (plugins.has(plugin.id)) throw new Error(`主题标识已注册：${plugin.id}`);
  if (!plugin.label.trim()) throw new Error(`主题「${plugin.id}」必须提供显示名称。`);
  if (!plugin.tokens?.light || !plugin.tokens.dark) throw new Error(`主题「${plugin.id}」必须同时提供浅色和深色令牌。`);
  validateTokens(plugin.tokens.light);
  validateTokens(plugin.tokens.dark);
  assertReadableTooltip(plugin);
  plugins.set(plugin.id, {
    apiVersion: 1,
    id: plugin.id,
    label: plugin.label,
    tokens: {
      light: Object.freeze({ ...plugin.tokens.light }),
      dark: Object.freeze({ ...plugin.tokens.dark }),
    },
  });
  registryVersion += 1;
  listeners.forEach((listener) => listener());
}

export function unregisterTheme(themeId: string) {
  if (!plugins.delete(themeId)) return;
  registryVersion += 1;
  listeners.forEach((listener) => listener());
}

export function listThemes() {
  return [...plugins.values()];
}

export function resolveThemeTokens(themeId: string, mode: ThemeMode) {
  const plugin = plugins.get(themeId);
  if (!plugin) throw new Error(`主题尚未注册：${themeId}`);
  return resolveTokens(plugin, mode);
}

export function getTooltipContrastRatio(themeId: string, mode: ThemeMode) {
  return tooltipContrast(resolveThemeTokens(themeId, mode));
}

export function applyTheme(themeId: string, mode: ThemeMode) {
  const tokens = resolveThemeTokens(themeId, mode);
  const root = document.documentElement;
  const nextTokens = new Set(Object.keys(tokens));
  appliedTokens.forEach((name) => {
    if (!nextTokens.has(name)) root.style.removeProperty(name);
  });
  for (const [name, value] of Object.entries(tokens) as [ThemeTokenName, string][]) {
    root.style.setProperty(name, value);
  }
  appliedTokens.clear();
  nextTokens.forEach((name) => appliedTokens.add(name));
  root.dataset.theme = mode;
  root.dataset.accent = themeId;
  root.style.colorScheme = mode;
}

export function subscribeThemeRegistry(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getThemeRegistryVersion() {
  return registryVersion;
}
