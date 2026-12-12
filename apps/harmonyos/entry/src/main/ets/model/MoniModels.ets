export class MoniNote {
  relativePath: string;
  title: string;
  content: string;
  size: number;
  modifiedAt: number;

  constructor(relativePath: string, title: string, content: string, size: number, modifiedAt: number) {
    this.relativePath = relativePath;
    this.title = title;
    this.content = content;
    this.size = size;
    this.modifiedAt = modifiedAt;
  }

  copy(): MoniNote {
    return new MoniNote(this.relativePath, this.title, this.content, this.size, this.modifiedAt);
  }
}

export class MoniSeedNote {
  source: string;
  destination: string;

  constructor(source: string, destination: string) {
    this.source = source;
    this.destination = destination;
  }
}

export class MoniPalette {
  canvas: string = '#f7f8f3';
  canvasSecondary: string = '#edf0e6';
  panel: string = '#ccffffff';
  panelStrong: string = '#f2ffffff';
  field: string = '#80ffffff';
  text: string = '#161a17';
  textSecondary: string = '#4a524b';
  muted: string = '#687168';
  accent: string = '#23a96e';
  accentSoft: string = '#2223a96e';
  accentText: string = '#ffffff';
  border: string = '#26161a17';
  highlight: string = '#e0ffffff';
  shadow: string = '#20161a17';
  panelRadius: number = 24;
  controlRadius: number = 14;
  borderWidth: number = 1;
  shadowRadius: number = 24;
  shadowOffsetY: number = 10;
  useGlass: boolean = true;

  static immersive(): MoniPalette {
    return new MoniPalette();
  }

  static cute(): MoniPalette {
    const palette: MoniPalette = new MoniPalette();
    palette.canvas = '#d9f6f1';
    palette.canvasSecondary = '#fcfbf5';
    palette.panel = '#fcfbf5';
    palette.panelStrong = '#fffdf5';
    palette.field = '#fffdf5';
    palette.text = '#4a2f17';
    palette.textSecondary = '#7a6046';
    palette.muted = '#6b543b';
    palette.accent = '#10bfae';
    palette.accentSoft = '#d9f6f1';
    palette.accentText = '#04332e';
    palette.border = '#a5c9bc';
    palette.highlight = '#ffffff';
    palette.shadow = '#a9c8b7';
    palette.panelRadius = 28;
    palette.controlRadius = 12;
    palette.borderWidth = 2;
    palette.shadowRadius = 0;
    palette.shadowOffsetY = 5;
    palette.useGlass = false;
    return palette;
  }
}
