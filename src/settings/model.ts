export type ThemePreference = 'system' | 'light' | 'dark';
export type MotionPreference = 'system' | 'full' | 'reduced';
export type EditorMode = 'live' | 'source';
export type NewNoteLocation = 'root' | 'current';
export type SettingsSection = 'editor' | 'files' | 'appearance' | 'shortcuts' | 'plugins' | 'agent' | 'data' | 'sync';

export interface EditorSettings {
  mode: EditorMode;
  lineNumbers: boolean;
  wordWrap: boolean;
  indentationGuides: boolean;
  fontSize: number;
  tabSize: number;
  useTabs: boolean;
  spellcheck: boolean;
  autoCloseBrackets: boolean;
  smartLists: boolean;
}

export interface FileSettings {
  newNoteLocation: NewNoteLocation;
  useWikiLinks: boolean;
  updateLinksOnRename: boolean;
  confirmDelete: boolean;
  showAllFiles: boolean;
}

export interface AppearanceSettings {
  theme: ThemePreference;
  accent: string;
  density: 'comfortable' | 'compact';
  showPageTitle: boolean;
  showDocumentTabs: boolean;
  showQuickRail: boolean;
  showRightPanel: boolean;
  showCollaborators: boolean;
  backgroundPattern: Record<string, boolean>;
  motion: MotionPreference;
  lowPowerMode: boolean;
}

export interface ShortcutSettings {
  bindings: Record<string, string[]>;
  updatedAt: string | null;
}

export interface AppSettings {
  version: 2;
  editor: EditorSettings;
  files: FileSettings;
  appearance: AppearanceSettings;
  shortcuts: ShortcutSettings;
}

export const defaultSettings: AppSettings = {
  version: 2,
  editor: {
    mode: 'live',
    lineNumbers: false,
    wordWrap: true,
    indentationGuides: false,
    fontSize: 16,
    tabSize: 2,
    useTabs: false,
    spellcheck: true,
    autoCloseBrackets: true,
    smartLists: true,
  },
  files: {
    newNoteLocation: 'current',
    useWikiLinks: true,
    updateLinksOnRename: true,
    confirmDelete: true,
    showAllFiles: true,
  },
  appearance: {
    theme: 'system',
    accent: 'mint',
    density: 'comfortable',
    showPageTitle: true,
    showDocumentTabs: true,
    showQuickRail: true,
    showRightPanel: true,
    showCollaborators: true,
    backgroundPattern: {},
    motion: 'system',
    lowPowerMode: false,
  },
  shortcuts: { bindings: {}, updatedAt: null },
};

const legacyPatternThemes = ['mint', 'coral', 'forest'];

function normalizeBackgroundPatterns(value: unknown): Record<string, boolean> {
  if (value === undefined) return {};
  if (typeof value === 'boolean') return Object.fromEntries(legacyPatternThemes.map((themeId) => [themeId, value]));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('点阵背景设置格式无效。');
  return Object.fromEntries(Object.entries(value).map(([themeId, enabled]) => {
    if (typeof enabled !== 'boolean') throw new Error('点阵背景设置必须使用布尔值。');
    return [themeId, enabled];
  }));
}

export function isBackgroundPatternEnabled(appearance: AppearanceSettings, accent: string) {
  return appearance.backgroundPattern[accent] ?? (accent !== 'glass' && accent !== 'powder-glass');
}

/** 首次启动时设置文件尚不存在，Rust 返回空对象；缺少的部分使用默认值。 */
export function normalizeSettings(value: unknown): AppSettings {
  if (value === null || value === undefined) return structuredClone(defaultSettings);
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('设置格式无效。');
  const source = value as Partial<AppSettings>;
  if (source.version !== undefined && source.version !== 2) throw new Error('设置版本不受当前客户端支持。');
  return {
    version: 2,
    editor: { ...defaultSettings.editor, ...source.editor },
    files: { ...defaultSettings.files, ...source.files },
    appearance: {
      ...defaultSettings.appearance,
      ...source.appearance,
      backgroundPattern: normalizeBackgroundPatterns(source.appearance?.backgroundPattern),
    },
    shortcuts: {
      bindings: { ...source.shortcuts?.bindings },
      updatedAt: source.shortcuts?.updatedAt ?? null,
    },
  };
}
