// 主题契约：令牌、语义部件、可声明的属性与取值语法。
// 应用与外部 Agent 共用这一份定义，校验器、编译器与 JSON Schema 都从这里读取。

export type ThemeMode = 'light' | 'dark';
export type ThemeTokenName = `--animal-${string}` | `--moni-${string}`;
export type ThemeTokens = Partial<Record<ThemeTokenName, string>>;

/** 第一版主题只有令牌。 */
export interface ThemeManifestV1 {
  apiVersion: 1;
  id: string;
  label: string;
  tokens: Record<ThemeMode, ThemeTokens>;
}

/**
 * 第二版主题在令牌之外可以按语义部件声明造型。
 * `slots` 的键是 `部件`、`部件:变体`、`部件:状态` 或 `部件:变体:状态`，
 * 值是属性名到取值的映射，属性与取值都由契约限定。
 */
export interface ThemeManifestV2 {
  apiVersion: 2;
  id: string;
  label: string;
  tokens: Record<ThemeMode, ThemeTokens>;
  slots?: Record<string, Record<string, string>>;
  /** 是否允许改变盒尺寸的属性与令牌；关闭时校验器拒绝它们。 */
  allowBoxSize?: boolean;
  /** 主题申请的运行时光效；未声明的开关一律关闭。 */
  effects?: ThemeEffects;
}

/** 运行时光效由应用实现，主题只声明是否启用。 */
export interface ThemeEffects {
  /** 指针光效：应用把指针位置写进玻璃表面，样式表据此绘制跟随指针的高光。 */
  pointerLight?: boolean;
}

export type ThemeManifest = ThemeManifestV1 | ThemeManifestV2;

export interface ValidatedTheme {
  apiVersion: 1 | 2;
  id: string;
  label: string;
  tokens: Record<ThemeMode, ThemeTokens>;
  slots: Record<string, Record<string, string>>;
  allowBoxSize: boolean;
  effects: { pointerLight: boolean };
}

export const THEME_ID_PATTERN = /^[a-z][a-z0-9-]*(?::[a-z][a-z0-9-]*)?$/;
export const TOKEN_NAME_PATTERN = /^--(?:animal|moni)-[a-z0-9-]+$/;

/** 改变盒尺寸的令牌：高度、间距、字号、字体与对话框内偏移。主题声明 allowBoxSize 之后才能设置。 */
export const BOX_SIZE_TOKEN_PATTERNS: readonly RegExp[] = [
  /^--animal-border-width$/,
  /^--moni-panel-border-width$/,
  /^--animal-height-[a-z0-9-]+$/,
  /^--animal-spacing-[a-z0-9-]+$/,
  /^--animal-font-size-[a-z0-9-]+$/,
  /^--animal-line-height-base$/,
  /^--animal-font-family$/,
  /^--animal-scrollbar-size$/,
  /^--moni-dialog-close-(?:top|right)(?:-compact)?$/,
  /^--moni-dialog-header-reserve$/,
];

export function isBoxSizeToken(name: string) {
  return BOX_SIZE_TOKEN_PATTERNS.some((pattern) => pattern.test(name));
}

export type SlotPropertyGroup = 'shape' | 'box';
export type SlotValueKind =
  | 'length'
  | 'lengths'
  | 'color'
  | 'shadow'
  | 'filter'
  | 'borderStyle'
  | 'fontFamily'
  | 'fontWeight'
  | 'lineHeight'
  | 'transition';

export interface SlotPropertyDefinition {
  /** 对应的 CSS 属性名。 */
  css: string;
  group: SlotPropertyGroup;
  kind: SlotValueKind;
  /** 绝对长度的上限（像素），超过即拒绝。 */
  max?: number;
}

export const SLOT_PROPERTIES = {
  borderRadius: { css: 'border-radius', group: 'shape', kind: 'lengths', max: 999 },
  borderColor: { css: 'border-color', group: 'shape', kind: 'color' },
  borderStyle: { css: 'border-style', group: 'shape', kind: 'borderStyle' },
  boxShadow: { css: 'box-shadow', group: 'shape', kind: 'shadow' },
  backgroundColor: { css: 'background-color', group: 'shape', kind: 'color' },
  backdropFilter: { css: 'backdrop-filter', group: 'shape', kind: 'filter' },
  outlineColor: { css: 'outline-color', group: 'shape', kind: 'color' },
  outlineOffset: { css: 'outline-offset', group: 'shape', kind: 'length', max: 64 },
  outlineWidth: { css: 'outline-width', group: 'shape', kind: 'length', max: 64 },
  outlineStyle: { css: 'outline-style', group: 'shape', kind: 'borderStyle' },
  color: { css: 'color', group: 'shape', kind: 'color' },
  transition: { css: 'transition', group: 'shape', kind: 'transition' },
  height: { css: 'height', group: 'box', kind: 'length', max: 400 },
  padding: { css: 'padding', group: 'box', kind: 'lengths', max: 200 },
  borderWidth: { css: 'border-width', group: 'box', kind: 'lengths', max: 32 },
  fontSize: { css: 'font-size', group: 'box', kind: 'length', max: 96 },
  fontFamily: { css: 'font-family', group: 'box', kind: 'fontFamily' },
  fontWeight: { css: 'font-weight', group: 'box', kind: 'fontWeight' },
  lineHeight: { css: 'line-height', group: 'box', kind: 'lineHeight' },
  letterSpacing: { css: 'letter-spacing', group: 'box', kind: 'length', max: 32 },
  gap: { css: 'gap', group: 'box', kind: 'lengths', max: 200 },
} as const satisfies Record<string, SlotPropertyDefinition>;

export type SlotPropertyName = keyof typeof SLOT_PROPERTIES;

const SHAPE_PROPERTIES = [
  'borderRadius',
  'borderColor',
  'borderStyle',
  'boxShadow',
  'backgroundColor',
  'backdropFilter',
  'outlineColor',
  'outlineOffset',
  'outlineWidth',
  'outlineStyle',
  'color',
  'transition',
] as const satisfies readonly SlotPropertyName[];

const BOX_PROPERTIES = [
  'height',
  'padding',
  'borderWidth',
  'fontSize',
  'fontFamily',
  'fontWeight',
  'lineHeight',
  'letterSpacing',
  'gap',
] as const satisfies readonly SlotPropertyName[];

const ALL_PROPERTIES = [...SHAPE_PROPERTIES, ...BOX_PROPERTIES] as const satisfies readonly SlotPropertyName[];

export const SLOT_STATES = ['hover', 'active', 'focus', 'disabled'] as const;
export type SlotState = (typeof SLOT_STATES)[number];

/** 状态对应的伪类，编译器把它接在部件选择器之后。 */
export const SLOT_STATE_SUFFIX: Record<SlotState, string> = {
  hover: ':hover',
  active: ':active',
  focus: ':focus-visible',
  disabled: ':disabled',
};

export interface SlotDefinition {
  label: string;
  variants: readonly string[];
  states: readonly SlotState[];
  properties: readonly SlotPropertyName[];
}

/**
 * 语义部件清单。应用的结构可以随意改动，主题只针对这里的部件名声明造型；
 * 部件到选择器的映射由应用的适配层持有，主题与外部 Agent 都不接触选择器。
 */
export const SLOTS = {
  panel: { label: '面板', variants: ['sidebar', 'info'], states: [], properties: ALL_PROPERTIES },
  tab: { label: '标签页', variants: ['selected'], states: ['hover', 'active', 'focus'], properties: ALL_PROPERTIES },
  tree: { label: '目录树项', variants: ['selected'], states: ['hover', 'focus'], properties: ALL_PROPERTIES },
  content: { label: '内容页', variants: [], states: [], properties: ALL_PROPERTIES },
  toolbar: { label: '工具条', variants: [], states: [], properties: ALL_PROPERTIES },
  button: {
    label: '按钮',
    variants: ['primary', 'default', 'text', 'danger'],
    states: ['hover', 'active', 'focus', 'disabled'],
    properties: ALL_PROPERTIES,
  },
  field: { label: '输入框', variants: ['error', 'warning'], states: ['hover', 'focus', 'disabled'], properties: ALL_PROPERTIES },
  switch: { label: '开关', variants: ['checked'], states: ['hover', 'focus', 'disabled'], properties: ALL_PROPERTIES },
  card: { label: '卡片', variants: [], states: ['hover'], properties: ALL_PROPERTIES },
  dialog: { label: '对话框', variants: ['settings'], states: [], properties: ALL_PROPERTIES },
  popover: { label: '浮层', variants: [], states: [], properties: ALL_PROPERTIES },
  notification: {
    label: '通知',
    variants: ['info', 'success', 'warning', 'error'],
    states: ['hover'],
    properties: ALL_PROPERTIES,
  },
  tooltip: { label: '提示气泡', variants: [], states: [], properties: ALL_PROPERTIES },
  selection: { label: '文本选区', variants: [], states: [], properties: ['color', 'backgroundColor'] },
  scrollbar: { label: '滚动条', variants: ['thumb', 'track'], states: [], properties: ['backgroundColor', 'borderRadius'] },
} as const satisfies Record<string, SlotDefinition>;

export type SlotName = keyof typeof SLOTS;

export const SLOT_NAMES = Object.keys(SLOTS) as SlotName[];

export interface ParsedSlotKey {
  slot: SlotName;
  variant: string | null;
  state: SlotState | null;
}

/** 解析 `部件`、`部件:变体`、`部件:状态`、`部件:变体:状态`；部件、变体或状态未在契约里声明时返回 null。 */
export function parseSlotKey(key: string): ParsedSlotKey | null {
  const parts = key.split(':');
  if (parts.length === 0 || parts.length > 3) return null;
  const [slot, second, third] = parts;
  if (!(slot in SLOTS)) return null;
  const definition: SlotDefinition = SLOTS[slot as SlotName];
  if (parts.length === 1) return { slot: slot as SlotName, variant: null, state: null };
  const isState = (value: string): value is SlotState => (SLOT_STATES as readonly string[]).includes(value);
  if (parts.length === 2) {
    if (isState(second)) return definition.states.includes(second) ? { slot: slot as SlotName, variant: null, state: second } : null;
    return definition.variants.includes(second) ? { slot: slot as SlotName, variant: second, state: null } : null;
  }
  if (!definition.variants.includes(second) || !isState(third) || !definition.states.includes(third)) return null;
  return { slot: slot as SlotName, variant: second, state: third };
}

/** 契约里全部合法的部件键，按 `部件`、`部件:变体`、`部件:状态`、`部件:变体:状态` 的顺序排列。 */
export function slotKeys(): string[] {
  const keys: string[] = [];
  for (const name of SLOT_NAMES) {
    const definition: SlotDefinition = SLOTS[name];
    keys.push(name);
    for (const variant of definition.variants) keys.push(`${name}:${variant}`);
    for (const state of definition.states) keys.push(`${name}:${state}`);
    for (const variant of definition.variants) {
      for (const state of definition.states) keys.push(`${name}:${variant}:${state}`);
    }
  }
  return keys;
}

/** 提示气泡的前景色与背景色必须是十六进制颜色，并且对比度达到 4.5。 */
export const TOOLTIP_TOKENS = {
  background: '--moni-tooltip-bg',
  foreground: '--moni-tooltip-text',
} as const;

export const MINIMUM_CONTRAST = 4.5;
