import { MoniNote, MoniPalette } from '../model/MoniModels';
import { MoniIconButton } from './MoniControls';

@Component
export struct MoniLibrary {
  @Prop palette: MoniPalette;
  @Prop notes: MoniNote[];
  @Prop subtitle: string;
  @Prop settingsDetail: string;
  @Prop selectedPath: string;
  @State query: string = '';
  onOpen: (note: MoniNote) => void = () => {};
  onNew: () => void = () => {};
  onImport: () => void = () => {};
  onSettings: () => void = () => {};

  private visibleNotes(): MoniNote[] {
    const keyword: string = this.query.trim().toLowerCase();
    if (keyword.length === 0) {
      return this.notes;
    }
    return this.notes.filter((note: MoniNote): boolean =>
      note.title.toLowerCase().includes(keyword) || note.content.toLowerCase().includes(keyword));
  }

  private location(note: MoniNote): string {
    const separator: number = note.relativePath.lastIndexOf('/');
    return separator < 0 ? '根目录' : note.relativePath.substring(0, separator);
  }

  @Builder
  NoteRow(note: MoniNote) {
    Row({ space: 10 }) {
      Column() {
        SymbolGlyph($r('sys.symbol.doc_text'))
          .fontSize(21)
          .fontColor([note.relativePath === this.selectedPath ? this.palette.accent : this.palette.muted])
      }
      .width(34)
      .height(34)
      .justifyContent(FlexAlign.Center)
      .borderRadius(this.palette.controlRadius)
      .backgroundColor(note.relativePath === this.selectedPath ? this.palette.accentSoft : Color.Transparent)
      Column({ space: 3 }) {
        Text(note.title)
          .fontSize(15)
          .fontWeight(note.relativePath === this.selectedPath ? FontWeight.Bold : FontWeight.Medium)
          .fontColor(this.palette.text)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
        Text(this.location(note))
          .fontSize(12)
          .fontColor(this.palette.muted)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)
    }
    .width('100%')
    .padding({ left: 10, right: 10, top: 9, bottom: 9 })
    .borderRadius(this.palette.controlRadius)
    .backgroundColor(note.relativePath === this.selectedPath ? this.palette.accentSoft : Color.Transparent)
    .border({ width: note.relativePath === this.selectedPath ? this.palette.borderWidth : 0, color: this.palette.border })
    .onClick(() => this.onOpen(note))
  }

  build() {
    Column({ space: 12 }) {
      Row({ space: 10 }) {
        Image($r('app.media.startIcon'))
          .width(42)
          .height(42)
          .borderRadius(13)
        Column({ space: 2 }) {
          Text('本地仓库')
            .fontSize(19)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.palette.text)
          Text(this.subtitle)
            .fontSize(12)
            .fontColor(this.palette.muted)
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)
        MoniIconButton({ palette: this.palette, icon: $r('sys.symbol.plus'), label: '新建笔记', onTap: () => this.onNew() })
      }
      .width('100%')
      Search({ value: this.query, placeholder: '搜索标题与正文' })
        .height(42)
        .backgroundColor(this.palette.field)
        .borderRadius(this.palette.controlRadius)
        .textFont({ size: 14 })
        .placeholderColor(this.palette.muted)
        .fontColor(this.palette.text)
        .onChange((text: string) => {
          this.query = text;
        })
      Row() {
        Text(`${this.visibleNotes().length} 篇笔记`)
          .fontSize(12)
          .fontColor(this.palette.muted)
        Blank()
        MoniIconButton({ palette: this.palette, icon: $r('sys.symbol.folder'), label: '导入 Markdown', compact: true, onTap: () => this.onImport() })
      }
      .width('100%')
      List({ space: 5 }) {
        ForEach(this.visibleNotes(), (note: MoniNote) => {
          ListItem() {
            this.NoteRow(note)
          }
        }, (note: MoniNote): string => note.relativePath)
      }
      .layoutWeight(1)
      .width('100%')
      .scrollBar(BarState.Auto)
      .edgeEffect(EdgeEffect.Spring)
      Row({ space: 10 }) {
        Column() {
          SymbolGlyph($r('sys.symbol.gearshape'))
            .fontSize(20)
            .fontColor([this.palette.textSecondary])
        }
        .width(36)
        .height(36)
        .justifyContent(FlexAlign.Center)
        Column({ space: 2 }) {
          Text('设置')
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.palette.text)
          Text(this.settingsDetail)
            .fontSize(11)
            .fontColor(this.palette.muted)
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)
      }
      .width('100%')
      .padding(10)
      .borderRadius(this.palette.controlRadius)
      .backgroundColor(this.palette.field)
      .onClick(() => this.onSettings())
    }
    .width('100%')
    .height('100%')
    .padding(16)
    .backgroundColor(this.palette.panel)
    .backgroundBlurStyle(this.palette.useGlass ? BlurStyle.COMPONENT_THICK : BlurStyle.NONE)
    .border({ width: this.palette.borderWidth, color: this.palette.border, radius: this.palette.panelRadius })
    .clip(true)
  }
}
