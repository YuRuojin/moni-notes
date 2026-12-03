export type ThemePreference = 'system' | 'light' | 'dark';
export type MotionPreference = 'system' | 'full' | 'reduced';
export type EditorMode = 'live' | 'source';
export type NewNoteLocation = 'root' | 'current';
export type SyncMode = 'localOnly' | 'personalServer' | 'teamServer';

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
  accent: 'mint' | 'coral' | 'forest';
  density: 'comfortable' | 'compact';
  showPageTitle: boolean;
  showQuickRail: boolean;
  showRightPanel: boolean;
  backgroundPattern: boolean;
  motion: MotionPreference;
  lowPowerMode: boolean;
}

export interface SyncSettings {
  mode: SyncMode;
  serverUrl: string;
  deviceName: string;
  requireTls: boolean;
}

export interface AppSettings {
  version: 1;
  editor: EditorSettings;
  files: FileSettings;
  appearance: AppearanceSettings;
  sync: Record<string, SyncSettings>;
}

export const defaultSettings: AppSettings = {
  version: 1,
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
    showQuickRail: true,
    showRightPanel: true,
    backgroundPattern: true,
    motion: 'system',
    lowPowerMode: false,
  },
  sync: {},
};

const SETTINGS_KEY = 'moni-notes.settings.v1';

export function loadSettings(): AppSettings {
  const stored = localStorage.getItem(SETTINGS_KEY);
  if (!stored) return structuredClone(defaultSettings);
  const settings = JSON.parse(stored) as Partial<AppSettings>;
  return {
    version: 1,
    editor: { ...defaultSettings.editor, ...settings.editor },
    files: { ...defaultSettings.files, ...settings.files },
    appearance: { ...defaultSettings.appearance, ...settings.appearance },
    sync: settings.sync ?? {},
  };
}

export function saveSettings(settings: AppSettings) {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}

export function getSyncSettings(settings: AppSettings, vaultId: string, team: boolean): SyncSettings {
  return settings.sync[vaultId] ?? {
    mode: team ? 'teamServer' : 'localOnly',
    serverUrl: '',
    deviceName: '我的设备',
    requireTls: true,
  };
}
