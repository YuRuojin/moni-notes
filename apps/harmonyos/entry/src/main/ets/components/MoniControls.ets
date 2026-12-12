import { MoniPalette } from '../model/MoniModels';

const DOT_ITEMS: number[] = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
  12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23,
  24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35,
  36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47
];

@Component
export struct MoniBackdrop {
  @Prop palette: MoniPalette;
  @Prop showDots: boolean;
  @Prop cuteTheme: boolean;

  build() {
    Stack({ alignContent: Alignment.TopStart }) {
      Column()
        .width('100%')
        .height('100%')
        .linearGradient({
          angle: 145,
          colors: [[this.palette.canvasSecondary, 0], [this.palette.canvas, 0.52], [this.palette.canvasSecondary, 1]]
        })
      if (this.cuteTheme) {
        Column()
          .width(240)
          .height(240)
          .position({ x: -70, y: -50 })
          .radialGradient({ center: ['50%', '50%'], radius: 160, colors: [['#8810bfae', 0], ['#0010bfae', 1]] })
        Column()
          .width(260)
          .height(260)
          .position({ x: '68%', y: '72%' })
          .radialGradient({ center: ['50%', '50%'], radius: 180, colors: [['#55f5b915', 0], ['#00f5b915', 1]] })
      } else {
        Column()
          .width(300)
          .height(300)
          .position({ x: -90, y: -40 })
          .radialGradient({ center: ['50%', '50%'], radius: 220, colors: [['#7070d7b0', 0], ['#0070d7b0', 1]] })
        Column()
          .width(280)
          .height(280)
          .position({ x: '65%', y: '4%' })
          .radialGradient({ center: ['50%', '50%'], radius: 210, colors: [['#66f3a5bd', 0], ['#00f3a5bd', 1]] })
        Column()
          .width(320)
          .height(320)
          .position({ x: '35%', y: '70%' })
          .radialGradient({ center: ['50%', '50%'], radius: 240, colors: [['#66f5d98c', 0], ['#00f5d98c', 1]] })
      }
      if (this.showDots) {
        ForEach(DOT_ITEMS, (dot: number) => {
          Circle()
            .width(3)
            .height(3)
            .fill(this.palette.border)
            .position({ x: `${(dot % 6) * 20}%`, y: `${Math.floor(dot / 6) * 14}%` })
        }, (dot: number): string => `dot-${dot}`)
      }
    }
    .width('100%')
    .height('100%')
    .hitTestBehavior(HitTestMode.None)
    .expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM])
  }
}

@Component
export struct MoniIconButton {
  @Prop palette: MoniPalette;
  @Prop icon: Resource;
  @Prop label: string;
  @Prop selected: boolean = false;
  @Prop compact: boolean = false;
  onTap: () => void = () => {};

  build() {
    Button() {
      SymbolGlyph(this.icon)
        .fontSize(this.compact ? 19 : 21)
        .fontColor([this.selected ? this.palette.accent : this.palette.textSecondary])
    }
    .type(ButtonType.Normal)
    .buttonStyle(ButtonStyleMode.NORMAL)
    .width(this.compact ? 36 : 42)
    .height(this.compact ? 36 : 42)
    .padding(0)
    .borderRadius(this.palette.controlRadius)
    .backgroundColor(this.selected ? this.palette.accentSoft : this.palette.field)
    .border({ width: this.palette.borderWidth, color: this.selected ? this.palette.accent : this.palette.border })
    .accessibilityText(this.label)
    .onClick(() => this.onTap())
  }
}

// 设置页里的开关行，右侧开关跟随设置值变化
@Component
export struct MoniToggleRow {
  @Prop palette: MoniPalette;
  @Prop title: string;
  @Prop description: string;
  @Prop checked: boolean;
  onToggle: (enabled: boolean) => void = () => {};

  build() {
    Row({ space: 12 }) {
      Column({ space: 4 }) {
        Text(this.title)
          .fontSize(15)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.palette.text)
        if (this.description.length > 0) {
          Text(this.description)
            .fontSize(12)
            .lineHeight(18)
            .fontColor(this.palette.muted)
        }
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)
      Toggle({ type: ToggleType.Switch, isOn: this.checked })
        .selectedColor(this.palette.accent)
        .onChange((enabled: boolean) => this.onToggle(enabled))
    }
    .width('100%')
    .padding({ top: 12, bottom: 12 })
  }
}
