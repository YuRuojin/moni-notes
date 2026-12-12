import { common } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { MoniSettingValues } from '../model/MoniSettingValues';

const STORE_OPTIONS: preferences.Options = { name: 'moni-notes-ui' };
const DEFAULT_FONT_SIZE: number = 16;

export class MoniSettings {
  private store: preferences.Preferences;

  constructor(context: common.UIAbilityContext) {
    this.store = preferences.getPreferencesSync(context, STORE_OPTIONS);
  }

  values(): MoniSettingValues {
    const values: MoniSettingValues = new MoniSettingValues();
    values.themeName = this.store.getSync('theme', 'immersive') as string;
    values.dotsVisible = this.store.getSync('dots', values.themeName === 'cute') as boolean;
    values.editorFontSize = this.store.getSync('editor-font-size', DEFAULT_FONT_SIZE) as number;
    values.showPageTitle = this.store.getSync('show-page-title', true) as boolean;
    values.newNoteLocation = this.store.getSync('new-note-location', 'current') as string;
    values.confirmDelete = this.store.getSync('confirm-delete', true) as boolean;
    values.showRightPanel = this.store.getSync('show-right-panel', true) as boolean;
    values.lowPowerMode = this.store.getSync('low-power-mode', false) as boolean;
    return values;
  }

  lastNotePath(): string {
    return this.store.getSync('last-note', '') as string;
  }

  saveValues(values: MoniSettingValues): void {
    this.store.putSync('theme', values.themeName);
    this.store.putSync('dots', values.dotsVisible);
    this.store.putSync('editor-font-size', values.editorFontSize);
    this.store.putSync('show-page-title', values.showPageTitle);
    this.store.putSync('new-note-location', values.newNoteLocation);
    this.store.putSync('confirm-delete', values.confirmDelete);
    this.store.putSync('show-right-panel', values.showRightPanel);
    this.store.putSync('low-power-mode', values.lowPowerMode);
    this.store.flush();
  }

  saveLastNote(relativePath: string): void {
    this.store.putSync('last-note', relativePath);
    this.store.flush();
  }
}
