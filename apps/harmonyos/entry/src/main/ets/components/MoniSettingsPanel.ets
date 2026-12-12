import { MoniPalette } from '../model/MoniModels';
import { MoniSettingValues } from '../model/MoniSettingValues';
import { MoniSyncProfile, MoniSyncProgress, MoniSyncStatus } from '../model/MoniSyncModels';
import { MoniToggleRow } from './MoniControls';
import { MoniSyncPanel } from './MoniSyncPanel';

class MoniSettingSection {
  key: string;
  title: string;

  constructor(key: string, title: string) {
    this.key = key;
    this.title = title;
  }
}

const SECTIONS: MoniSettingSection[] = [
  new MoniSettingSection('editor', '编辑器'),
  new MoniSettingSection('files', '文件与链接'),
  new MoniSettingSection('appearance', '外观'),
  new MoniSettingSection('shortcuts', '快捷键'),
  new MoniSettingSection('data', '数据'),
  new MoniSettingSection('sync', '同步')
];
const FONT_SIZES: number[] = [14, 16, 18, 20, 22];

@Component
export struct MoniSettingsPanel {
  @Prop palette: MoniPalette;
  @Prop settingValues: MoniSettingValues;
  @Prop noteCount: number;
  @Prop syncStatus: MoniSyncStatus;
  @Prop syncProfile: MoniSyncProfile;
  @Prop syncProgress: MoniSyncProgress;
  @Prop syncPasswordSaved: boolean;
  @Prop syncTestResult: string;
  @Prop syncTesting: boolean;
  onChange: (values: MoniSettingValues) => void = () => {};
  onImport: () => void = () => {};
  onExport: () => void = () => {};
  onDelete: () => void = () => {};
  onSyncSave: (profile: MoniSyncProfile, password: string | undefined) => void = () => {};
  onSyncTest: (profile: MoniSyncProfile, password: string | undefined) => void = () => {};
  onSync: () => void = () => {};
  onSyncForce: () => void = () => {};
  onOpenPath: (relativePath: string) => void = () => {};
  @State currentSection: string = 'editor';

  private updateValues(): void {
    this.onChange(this.settingValues.copy());
  }

  private chooseTheme(themeName: string): void {
    this.settingValues.themeName = themeName;
    this.settingValues.dotsVisible = themeName === 'cute';
    this.updateValues();
  }

  @Builder
  SectionHeading(title: string, description: string) {
    Column({ space: 6 }) {
      Text(title)
        .fontSize(23)
        .fontWeight(FontWeight.Bold)
        .fontColor(this.palette.text)
      Text(description)
        .fontSize(13)
        .lineHeight(19)
        .fontColor(this.palette.muted)
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
    .margin({ bottom: 8 })
  }

  @Builder
  ThemeChoice(themeId: string, title: string, description: string, firstColor: string, secondColor: string) {
    Row({ space: 12 }) {
      Stack() {
        Circle().width(42).height(42).fill(firstColor)
        Circle().width(24).height(24).fill(secondColor).position({ x: 21, y: 21 })
      }
      .width(48)
      .height(48)
      Column({ space: 4 }) {
        Text(title).fontSize(16).fontWeight(FontWeight.Bold).fontColor(this.palette.text)
        Text(description).fontSize(12).fontColor(this.palette.muted)
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)
      if (this.settingValues.themeName === themeId) {
        SymbolGlyph($r('sys.symbol.checkmark_circle')).fontSize(23).fontColor([this.palette.accent])
      }
    }
    .width('100%')
    .padding(14)
    .borderRadius(this.palette.controlRadius)
    .backgroundColor(this.palette.field)
    .border({ width: this.settingValues.themeName === themeId ? 2 : 1,
      color: this.settingValues.themeName === themeId ? this.palette.accent : this.palette.border })
    .onClick(() => this.chooseTheme(themeId))
  }

  @Builder
  CapabilityNote(text: string) {
    Text(text)
      .fontSize(14)
      .lineHeight(23)
      .fontColor(this.palette.textSecondary)
      .width('100%')
      .padding(16)
      .borderRadius(this.palette.controlRadius)
      .backgroundColor(this.palette.field)
  }

  @Builder
  EditorSettings() {
    this.SectionHeading('编辑器', '调整输入与正文排版。')
    Text('正文字体大小')
      .fontSize(15).fontColor(this.palette.text).width('100%')
    Select([{ value: '14' }, { value: '16' }, { value: '18' }, { value: '20' }, { value: '22' }])
      .selected(FONT_SIZES.indexOf(this.settingValues.editorFontSize))
      .value(`${this.settingValues.editorFontSize}`)
      .fontColor(this.palette.text)
      .backgroundColor(this.palette.field)
      .optionFontColor(this.palette.text)
      .onSelect((index: number, _: string) => {
        this.settingValues.editorFontSize = FONT_SIZES[index];
        this.updateValues();
      })
    MoniToggleRow({ palette: this.palette, title: '显示页内标题', description: '在正文卡片顶部显示当前笔记名称。',
      checked: this.settingValues.showPageTitle,
      onToggle: (enabled: boolean) => {
        this.settingValues.showPageTitle = enabled;
        this.updateValues();
      } })
  }

  @Builder
  FileSettings() {
    this.SectionHeading('文件与链接', '设置新笔记位置与文件操作确认。')
    Text('新建笔记的位置').fontSize(15).fontColor(this.palette.text).width('100%')
    Select([{ value: '当前目录' }, { value: '仓库根目录' }])
      .selected(this.settingValues.newNoteLocation === 'current' ? 0 : 1)
      .value(this.settingValues.newNoteLocation === 'current' ? '当前目录' : '仓库根目录')
      .fontColor(this.palette.text)
      .backgroundColor(this.palette.field)
      .optionFontColor(this.palette.text)
      .onSelect((index: number, _: string) => {
        this.settingValues.newNoteLocation = index === 0 ? 'current' : 'root';
        this.updateValues();
      })
    MoniToggleRow({ palette: this.palette, title: '删除前确认', description: '删除当前笔记前显示系统确认框。',
      checked: this.settingValues.confirmDelete,
      onToggle: (enabled: boolean) => {
        this.settingValues.confirmDelete = enabled;
        this.updateValues();
      } })
  }

  @Builder
  AppearanceSettings() {
    this.SectionHeading('外观', '调整主题、信息栏、点阵与渲染负载。')
    this.ThemeChoice('immersive', '沉浸光感', '系统材质、柔光背景与通透玻璃', '#70d7b0', '#f3a5bd')
    this.ThemeChoice('cute', '可爱薄荷', '奶油纸张、圆润描边与立体按钮', '#10bfae', '#fff2c2')
    MoniToggleRow({ palette: this.palette, title: '显示双层点阵背景', description: '关闭后保留主题渐变与玻璃材质。',
      checked: this.settingValues.dotsVisible,
      onToggle: (enabled: boolean) => {
        this.settingValues.dotsVisible = enabled;
        this.updateValues();
      } })
    MoniToggleRow({ palette: this.palette, title: '显示笔记信息栏', description: '控制页眉与正文卡片的小标题、链接与反向链接入口。',
      checked: this.settingValues.showRightPanel,
      onToggle: (enabled: boolean) => {
        this.settingValues.showRightPanel = enabled;
        this.updateValues();
      } })
    MoniToggleRow({ palette: this.palette, title: '低负载模式', description: '关闭点阵、实时模糊和装饰阴影。',
      checked: this.settingValues.lowPowerMode,
      onToggle: (enabled: boolean) => {
        this.settingValues.lowPowerMode = enabled;
        this.updateValues();
      } })
  }

  @Builder
  DataSettings() {
    this.SectionHeading('数据', '管理这台设备上的 Markdown 工作区。')
    Column({ space: 10 }) {
      Text(`笔记数量  ${this.noteCount}`).fontSize(14).fontColor(this.palette.text).width('100%')
      Text('保存位置  应用文件 / workspaces / 本地仓库').fontSize(14).fontColor(this.palette.text).width('100%')
      Text('正文保存在这台设备，配置同步后会与其他设备保持一致。').fontSize(12).fontColor(this.palette.muted).width('100%')
    }
    .width('100%').padding(16).borderRadius(this.palette.controlRadius).backgroundColor(this.palette.field)
    Button('导入 Markdown').width('100%').fontColor(this.palette.text).backgroundColor(this.palette.field)
      .onClick(() => this.onImport())
    Button('导出当前笔记').width('100%').fontColor(this.palette.text).backgroundColor(this.palette.field)
      .onClick(() => this.onExport())
    Button('删除当前笔记', { role: ButtonRole.ERROR }).width('100%')
      .onClick(() => this.onDelete())
  }

  build() {
    Column({ space: 14 }) {
      Scroll() {
        Row({ space: 8 }) {
          ForEach(SECTIONS, (section: MoniSettingSection) => {
            Text(section.title)
              .fontSize(13)
              .fontWeight(this.currentSection === section.key ? FontWeight.Bold : FontWeight.Normal)
              .fontColor(this.currentSection === section.key ? this.palette.accentText : this.palette.text)
              .padding({ left: 12, right: 12, top: 9, bottom: 9 })
              .borderRadius(999)
              .backgroundColor(this.currentSection === section.key ? this.palette.accent : this.palette.field)
              .onClick(() => {
                this.currentSection = section.key;
              })
          }, (section: MoniSettingSection): string => section.key)
        }
        .padding({ bottom: 2 })
      }
      .scrollable(ScrollDirection.Horizontal)
      .scrollBar(BarState.Off)
      .align(Alignment.Start)
      .width('100%')
      Scroll() {
        Column({ space: 14 }) {
          if (this.currentSection === 'editor') {
            this.EditorSettings()
          } else if (this.currentSection === 'files') {
            this.FileSettings()
          } else if (this.currentSection === 'appearance') {
            this.AppearanceSettings()
          } else if (this.currentSection === 'shortcuts') {
            this.SectionHeading('快捷键', '鸿蒙触屏与键盘操作。')
            this.CapabilityNote('目录按钮或左侧边缘滑动：打开笔记目录\n返回键：关闭目录或面板\n正文编辑后自动保存，也可以点击右下角勾选按钮立即保存。')
          } else if (this.currentSection === 'data') {
            this.DataSettings()
          } else {
            this.SectionHeading('同步', '通过 WebDAV 与其他设备同步这个仓库的笔记、目录和附件。')
            MoniSyncPanel({
              palette: this.palette,
              status: this.syncStatus,
              profile: this.syncProfile,
              progress: this.syncProgress,
              passwordSaved: this.syncPasswordSaved,
              testResult: this.syncTestResult,
              testing: this.syncTesting,
              onSave: (profile: MoniSyncProfile, password: string | undefined) => this.onSyncSave(profile, password),
              onTest: (profile: MoniSyncProfile, password: string | undefined) => this.onSyncTest(profile, password),
              onSync: () => this.onSync(),
              onForce: () => this.onSyncForce(),
              onOpenPath: (relativePath: string) => this.onOpenPath(relativePath)
            })
          }
        }
        .alignItems(HorizontalAlign.Start)
        .width('100%')
        .padding({ bottom: 24 })
      }
      .layoutWeight(1)
      .width('100%')
      .align(Alignment.Start)
      .scrollBar(BarState.Auto)
    }
    .width('100%')
    .height('100%')
    .padding({ left: 20, right: 20, top: 8 })
  }
}
