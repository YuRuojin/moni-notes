import type { ThemeManifest } from '@moni-notes/theme-sdk';

export type {
  ThemeEffects,
  ThemeManifest,
  ThemeManifestV1,
  ThemeManifestV2,
  ThemeMode,
  ThemeTokenName,
  ThemeTokens,
  ValidatedTheme,
} from '@moni-notes/theme-sdk';

/** 主题清单在应用里的名字：内置主题与插件主题共用同一份格式。 */
export type ThemePlugin = ThemeManifest;
