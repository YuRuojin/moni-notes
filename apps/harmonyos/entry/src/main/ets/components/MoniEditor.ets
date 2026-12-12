import { MoniNote, MoniPalette } from '../model/MoniModels';
import { MoniIconButton } from './MoniControls';

@Component
export struct MoniEditor {
  @Prop palette: MoniPalette;
  @Prop note: MoniNote | undefined;
  @Prop draft: string;
  @Prop savedLabel: string;
  @Prop editorFontSize: number;
  @Prop showPageTitle: boolean;
  @Prop showInfo: boolean;
  @Prop @Watch('revealText') revealPosition: number = -1;
  private readonly textController: TextAreaController = new TextAreaController();
  onEdit: (text: string) => void = () => {};
  onSave: () => void = () => {};
  onInfo: () => void = () => {};
  onExport: () => void = () => {};
  onRevealHandled: () => void = () => {};

  // 小标题的位置从 # 开始，光标放在标题文字之前
  private caretOffsetOf(position: number): number {
    let index: number = position;
    while (index < this.draft.length && this.draft.charCodeAt(index) === 35) {
      index += 1;
    }
    while (index < this.draft.length && (this.draft.charCodeAt(index) === 32 || this.draft.charCodeAt(index) === 9)) {
      index += 1;
    }
    return index;
  }

  // 笔记信息的半模态收起之后，让正文获得焦点并把光标放到小标题处，正文随之滚动到可见位置
  private revealText(): void {
    if (this.revealPosition < 0) {
      return;
    }
    const position: number = this.caretOffsetOf(this.revealPosition);
    setTimeout(() => {
      this.getUIContext().getFocusController().requestFocus('moni-note-body');
      this.textController.caretPosition(position);
      this.onRevealHandled();
    }, 350);
  }

  build() {
    Column() {
      if (this.note !== undefined) {
        Row({ space: 10 }) {
          Column() {
            SymbolGlyph($r('sys.symbol.doc_text'))
              .fontSize(24)
              .fontColor([this.palette.accent])
          }
          .width(42)
          .height(42)
          .justifyContent(FlexAlign.Center)
          .borderRadius(this.palette.controlRadius)
          .backgroundColor(this.palette.accentSoft)
          Text(this.note.title)
            .fontSize(22)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.palette.text)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .layoutWeight(1)
          if (this.showInfo) {
            MoniIconButton({ palette: this.palette, icon: $r('sys.symbol.info_circle'), label: '笔记信息', compact: true, onTap: () => this.onInfo() })
          }
          MoniIconButton({ palette: this.palette, icon: $r('sys.symbol.upload'), label: '导出 Markdown', compact: true, onTap: () => this.onExport() })
        }
        .width('100%')
        .padding({ left: 20, right: 20, top: 16, bottom: 16 })
        .visibility(this.showPageTitle ? Visibility.Visible : Visibility.None)
        TextArea({ text: this.draft, placeholder: '用 Markdown 记录此刻的想法…', controller: this.textController })
          .id('moni-note-body')
          .width('100%')
          .layoutWeight(1)
          .padding({ left: 24, right: 24, top: 12, bottom: 12 })
          .fontSize(this.editorFontSize)
          .fontColor(this.palette.text)
          .placeholderColor(this.palette.muted)
          .caretColor(this.palette.accent)
          .backgroundColor(Color.Transparent)
          .borderRadius(0)
          .onChange((text: string) => this.onEdit(text))
        Row({ space: 8 }) {
          Circle()
            .width(7)
            .height(7)
            .fill(this.palette.accent)
          Text(this.savedLabel)
            .fontSize(12)
            .fontColor(this.palette.muted)
          Blank()
          Text(`${this.draft.length} 字符`)
            .fontSize(12)
            .fontColor(this.palette.muted)
          MoniIconButton({ palette: this.palette, icon: $r('sys.symbol.checkmark'), label: '立即保存', compact: true, onTap: () => this.onSave() })
        }
        .width('100%')
        .height(52)
        .padding({ left: 20, right: 12 })
        .backgroundColor(this.palette.field)
        .border({ width: { top: this.palette.borderWidth }, color: this.palette.border })
      } else {
        Column({ space: 14 }) {
          Image($r('app.media.startIcon'))
            .width(92)
            .height(92)
            .borderRadius(26)
          Text('打开一座笔记苗圃')
            .fontSize(23)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.palette.text)
          Text('从目录选择一篇笔记，或新建一页开始记录。')
            .fontSize(14)
            .fontColor(this.palette.muted)
        }
        .width('100%')
        .layoutWeight(1)
        .justifyContent(FlexAlign.Center)
      }
    }
    .width('100%')
    .height('100%')
    .backgroundColor(this.palette.panel)
    .backgroundBlurStyle(this.palette.useGlass ? BlurStyle.COMPONENT_REGULAR : BlurStyle.NONE)
    .border({ width: this.palette.borderWidth, color: this.palette.border, radius: this.palette.panelRadius })
    .shadow({ radius: this.palette.shadowRadius, color: this.palette.shadow, offsetY: this.palette.shadowOffsetY })
    .clip(true)
  }
}
