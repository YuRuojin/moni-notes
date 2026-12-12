import { MoniNote, MoniPalette } from '../model/MoniModels';
import { MoniAnalysis, MoniBacklink, MoniHeading, MoniLink } from '../data/MoniMarkdownAnalysis';

const TAB_ICONS: Record<string, Resource> = {
  'outline': $r('sys.symbol.list_bullet'),
  'links': $r('sys.symbol.link'),
  'backlinks': $r('sys.symbol.share')
};

class MoniTabSpec {
  key: string = '';
  label: string = '';
  count: number = 0;
}

@Component
export struct MoniInfoPanel {
  @Prop palette: MoniPalette;
  @Prop activeNote: MoniNote;
  @Prop analysis: MoniAnalysis;
  @Prop notes: MoniNote[];
  @Prop backlinks: MoniBacklink[];
  @Prop loading: boolean;
  @Prop failure: string;
  @Prop characterCount: number;
  onReveal: (position: number) => void = () => {};
  onWikiLink: (target: string) => void = () => {};
  onExternalLink: (target: string) => void = () => {};
  onOpenPath: (path: string) => void = () => {};
  @State currentTab: string = 'outline';

  private wikiTargetPath(target: string): string | undefined {
    const note: MoniNote | undefined = this.notes.find((candidate: MoniNote): boolean => candidate.title === target);
    return note === undefined ? undefined : note.relativePath;
  }

  @Builder
  TabButton(spec: MoniTabSpec) {
    Button() {
      Row({ space: 5 }) {
        SymbolGlyph(TAB_ICONS[spec.key]).fontSize(17)
          .fontColor([this.currentTab === spec.key ? this.palette.accent : this.palette.muted])
        Text(`${spec.count}`).fontSize(12)
          .fontColor(this.currentTab === spec.key ? this.palette.accent : this.palette.muted)
      }
    }
    .type(ButtonType.Normal)
    .buttonStyle(ButtonStyleMode.NORMAL)
    .height(38)
    .layoutWeight(1)
    .borderRadius(this.palette.controlRadius)
    .backgroundColor(this.currentTab === spec.key ? this.palette.accentSoft : Color.Transparent)
    .accessibilityText(`${spec.label} ${spec.count}`)
    .onClick(() => {
      this.currentTab = spec.key;
    })
  }

  @Builder
  Empty(text: string) {
    Column({ space: 10 }) {
      SymbolGlyph($r('sys.symbol.doc_text')).fontSize(32).fontColor([this.palette.muted])
      Text(text).fontSize(13).fontColor(this.palette.muted)
    }
    .width('100%')
    .padding({ top: 36, bottom: 36 })
  }

  @Builder
  Outline() {
    if (this.analysis.headings.length === 0) {
      this.Empty('这篇笔记还没有小标题')
    } else {
      List({ space: 5 }) {
        ForEach(this.analysis.headings, (heading: MoniHeading) => {
          ListItem() {
            Text(`H${heading.level} · ${heading.text}`)
              .fontSize(14)
              .fontColor(this.palette.text)
              .maxLines(2)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
              .width('100%')
              .padding({ left: 10 + (heading.level - 1) * 12, right: 10, top: 11, bottom: 11 })
              .borderRadius(this.palette.controlRadius)
              .backgroundColor(this.palette.field)
              .onClick(() => this.onReveal(heading.position))
          }
        }, (heading: MoniHeading): string => heading.key)
      }
      .width('100%')
      .layoutWeight(1)
      .scrollBar(BarState.Auto)
    }
  }

  @Builder
  LinkRow(link: MoniLink) {
    Row({ space: 10 }) {
      SymbolGlyph(link.kind === 'wiki' ? $r('sys.symbol.doc_text') : $r('sys.symbol.link'))
        .fontSize(18).fontColor([link.kind === 'wiki' ? this.palette.accent : this.palette.textSecondary])
      Column({ space: 3 }) {
        Text(link.label).fontSize(14).fontWeight(FontWeight.Medium).fontColor(this.palette.text)
          .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis })
        Text(this.linkDetail(link)).fontSize(11).fontColor(this.palette.muted)
          .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis })
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)
    }
    .width('100%')
    .padding(11)
    .borderRadius(this.palette.controlRadius)
    .backgroundColor(this.palette.field)
    .onClick(() => {
      if (link.kind === 'wiki') {
        this.onWikiLink(link.target);
      } else {
        this.onExternalLink(link.target);
      }
    })
  }

  private linkDetail(link: MoniLink): string {
    const section: string = link.section.length > 0 ? link.section : '正文开头';
    if (link.kind !== 'wiki') {
      return `${section} · ${link.target}`;
    }
    const path: string | undefined = this.wikiTargetPath(link.target);
    return `${section} · ${path === undefined ? '未创建' : path}`;
  }

  @Builder
  Links() {
    if (this.analysis.links.length === 0) {
      this.Empty('当前笔记中没有链接')
    } else {
      List({ space: 6 }) {
        ForEach(this.analysis.links, (link: MoniLink) => {
          ListItem() {
            this.LinkRow(link)
          }
        }, (link: MoniLink): string => link.key)
      }
      .width('100%')
      .layoutWeight(1)
      .scrollBar(BarState.Auto)
    }
  }

  @Builder
  Backlinks() {
    if (this.backlinks.length === 0) {
      this.Empty('还没有其他笔记链接到这里')
    } else {
      List({ space: 6 }) {
        ForEach(this.backlinks, (backlink: MoniBacklink) => {
          ListItem() {
            Row({ space: 10 }) {
              SymbolGlyph($r('sys.symbol.doc_text')).fontSize(18).fontColor([this.palette.accent])
              Column({ space: 3 }) {
                Text(backlink.title).fontSize(14).fontWeight(FontWeight.Medium).fontColor(this.palette.text)
                Text(backlink.relativePath).fontSize(11).fontColor(this.palette.muted)
                  .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis })
              }
              .alignItems(HorizontalAlign.Start)
              .layoutWeight(1)
            }
            .width('100%')
            .padding(11)
            .borderRadius(this.palette.controlRadius)
            .backgroundColor(this.palette.field)
            .onClick(() => this.onOpenPath(backlink.relativePath))
          }
        }, (backlink: MoniBacklink): string => backlink.relativePath)
      }
      .width('100%')
      .layoutWeight(1)
      .scrollBar(BarState.Auto)
    }
  }

  @Builder
  Content() {
    if (this.failure.length > 0) {
      Column({ space: 10 }) {
        SymbolGlyph($r('sys.symbol.exclamationmark_triangle')).fontSize(32).fontColor([this.palette.accent])
        Text(this.failure).fontSize(13).fontColor(this.palette.text)
      }
      .width('100%')
      .padding({ top: 36, bottom: 36 })
    } else if (this.loading) {
      Column({ space: 10 }) {
        LoadingProgress().width(32).height(32).color(this.palette.accent)
        Text('正在读取笔记信息').fontSize(13).fontColor(this.palette.muted)
      }
      .width('100%')
      .padding({ top: 36, bottom: 36 })
    } else if (this.currentTab === 'outline') {
      this.Outline()
    } else if (this.currentTab === 'links') {
      this.Links()
    } else {
      this.Backlinks()
    }
  }

  build() {
    Column({ space: 12 }) {
      Row({ space: 6 }) {
        this.TabButton({ key: 'outline', label: '小标题', count: this.analysis.headings.length })
        this.TabButton({ key: 'links', label: '链接', count: this.analysis.links.length })
        this.TabButton({ key: 'backlinks', label: '反向链接', count: this.backlinks.length })
      }
      .width('100%')
      Column() {
        this.Content()
      }
      .width('100%')
      .layoutWeight(1)
      Text(`${this.activeNote.relativePath} · ${this.characterCount} 字符`)
        .fontSize(11)
        .fontColor(this.palette.muted)
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
        .width('100%')
    }
    .width('100%')
    .height('100%')
    .padding({ left: 18, right: 18, top: 4, bottom: 16 })
  }
}
