export class MoniSettingValues {
  themeName: string = 'immersive';
  dotsVisible: boolean = false;
  editorFontSize: number = 16;
  showPageTitle: boolean = true;
  newNoteLocation: string = 'current';
  confirmDelete: boolean = true;
  showRightPanel: boolean = true;
  lowPowerMode: boolean = false;

  copy(): MoniSettingValues {
    const values: MoniSettingValues = new MoniSettingValues();
    values.themeName = this.themeName;
    values.dotsVisible = this.dotsVisible;
    values.editorFontSize = this.editorFontSize;
    values.showPageTitle = this.showPageTitle;
    values.newNoteLocation = this.newNoteLocation;
    values.confirmDelete = this.confirmDelete;
    values.showRightPanel = this.showRightPanel;
    values.lowPowerMode = this.lowPowerMode;
    return values;
  }
}
