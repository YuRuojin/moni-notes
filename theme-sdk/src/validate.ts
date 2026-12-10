// 主题校验器：令牌、语义部件声明与取值语法。
// 校验失败时一次性列出全部问题，外部 Agent 可以据此逐条修正。

import {
  MINIMUM_CONTRAST,
  SLOT_PROPERTIES,
  SLOTS,
  THEME_ID_PATTERN,
  TOKEN_NAME_PATTERN,
  TOOLTIP_TOKENS,
  isBoxSizeToken,
  parseSlotKey,
  type SlotDefinition,
  type SlotPropertyDefinition,
  type SlotPropertyName,
  type SlotValueKind,
  type ThemeMode,
  type ThemeTokens,
  type ValidatedTheme,
} from './contract.js';

export class ThemeValidationError extends Error {
  readonly issues: readonly string[];

  constructor(label: string, issues: readonly string[]) {
    super(`主题「${label}」未通过校验：\n${issues.map((issue, index) => `${index + 1}. ${issue}`).join('\n')}`);
    this.name = 'ThemeValidationError';
    this.issues = issues;
  }
}

/** 会截断声明或引入外部资源的构造，在令牌与部件取值里一律拒绝。 */
const FORBIDDEN_IN_TOKEN = /[;{}<>@\\]|\/\*|\*\//;
const FORBIDDEN_IN_SLOT_VALUE = /[;{}<>@\\]|\/\*|\*\/|url\(|expression\(|javascript:|image-set\(|!important/i;

const LENGTH_PATTERN = /^-?(?:\d+\.?\d*|\.\d+)(px|rem|em|%|vw|vh|ch)$/;
const NUMBER_PATTERN = /^-?(?:\d+\.?\d*|\.\d+)$/;
const HEX_PATTERN = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const VAR_PATTERN = /^var\(\s*(--(?:animal|moni)-[a-z0-9-]+)\s*(?:,\s*([\s\S]+))?\)$/;
const COLOR_FUNCTION_PATTERN = /^(rgba?|hsla?)\(([\d\s.,%/-]+)\)$/i;
const NAMED_COLORS = new Set([
  'transparent', 'currentcolor', 'white', 'black', 'red', 'green', 'blue', 'gray', 'grey', 'silver',
  'yellow', 'orange', 'purple', 'pink', 'brown', 'cyan', 'magenta', 'navy', 'teal', 'olive', 'lime',
  'maroon', 'aqua', 'fuchsia',
]);
const BORDER_STYLES = new Set(['none', 'solid', 'dashed', 'dotted', 'double', 'groove', 'ridge', 'inset', 'outset']);
const FONT_WEIGHT_KEYWORDS = new Set(['normal', 'bold', 'bolder', 'lighter']);
const GENERIC_FAMILIES = new Set([
  'sans-serif', 'serif', 'monospace', 'system-ui', 'ui-sans-serif', 'ui-serif', 'ui-monospace', 'cursive', 'fantasy',
]);
const FILTER_FUNCTIONS = new Set([
  'blur', 'saturate', 'brightness', 'contrast', 'opacity', 'grayscale', 'sepia', 'hue-rotate', 'invert',
]);
const TRANSITION_PROPERTIES = new Set([
  'background-color', 'border-color', 'border-radius', 'box-shadow', 'color', 'opacity', 'transform',
  'outline-color', 'outline-offset', 'filter', 'backdrop-filter',
]);
const EASING_KEYWORDS = new Set(['ease', 'linear', 'ease-in', 'ease-out', 'ease-in-out']);
const LENGTH_FUNCTIONS = new Set(['calc', 'min', 'max', 'clamp']);

function splitTopLevel(value: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of value) {
    if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    if (depth === 0 && char === separator) {
      parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter((part) => part.length > 0);
}

function isBalanced(value: string) {
  let depth = 0;
  for (const char of value) {
    if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    if (depth < 0) return false;
  }
  return depth === 0;
}

function functionName(token: string): { name: string; inner: string } | null {
  const open = token.indexOf('(');
  if (open <= 0 || !token.endsWith(')')) return null;
  return { name: token.slice(0, open).toLowerCase(), inner: token.slice(open + 1, -1) };
}

function isVarReference(token: string) {
  const match = VAR_PATTERN.exec(token);
  if (!match) return false;
  const fallback = match[2];
  return fallback === undefined || isBalanced(fallback);
}

function checkLength(token: string, max: number | undefined): string | null {
  if (token === '0') return null;
  if (LENGTH_PATTERN.test(token)) {
    if (max !== undefined && token.endsWith('px') && Math.abs(Number.parseFloat(token)) > max) {
      return `长度 ${token} 超过上限 ${max}px`;
    }
    return null;
  }
  if (isVarReference(token)) return null;
  const fn = functionName(token);
  if (fn && LENGTH_FUNCTIONS.has(fn.name)) {
    const inner = splitTopLevel(fn.inner, ' ').flatMap((part) => splitTopLevel(part, ','));
    for (const item of inner) {
      if (item === '+' || item === '-' || item === '*' || item === '/') continue;
      if (NUMBER_PATTERN.test(item) || isVarReference(item)) continue;
      const problem = checkLength(item, max);
      if (problem) return `${token} 内的 ${item} 不合法：${problem}`;
    }
    return null;
  }
  return `${token} 不是长度`;
}

function checkColor(token: string): string | null {
  if (HEX_PATTERN.test(token)) return null;
  if (NAMED_COLORS.has(token.toLowerCase())) return null;
  if (isVarReference(token)) return null;
  const fn = functionName(token);
  if (!fn) return `${token} 不是颜色`;
  if (COLOR_FUNCTION_PATTERN.test(token)) return null;
  if (fn.name === 'color-mix') {
    const parts = splitTopLevel(fn.inner, ',');
    if (parts.length < 3 || !/^in\s+(srgb|srgb-linear|oklab|oklch|lab|lch)$/i.test(parts[0] ?? '')) {
      return `${token} 的 color-mix 写法不合法`;
    }
    for (const part of parts.slice(1)) {
      const items = splitTopLevel(part, ' ');
      const colorProblem = checkColor(items[0] ?? '');
      if (colorProblem) return `${token} 内的 ${items[0]} 不合法：${colorProblem}`;
      for (const item of items.slice(1)) {
        if (!/^\d+(\.\d+)?%$/.test(item)) return `${token} 内的 ${item} 不是百分比`;
      }
    }
    return null;
  }
  return `${token} 不是颜色`;
}

/** 把颜色解析成 sRGB 通道，用于对比度计算；无法解析或带透明度时返回 null。 */
function resolveColor(token: string): [number, number, number] | null {
  const hex = HEX_PATTERN.exec(token);
  if (hex) {
    const digits = hex[0].slice(1);
    if (digits.length === 8) return null;
    const full = digits.length === 3 ? [...digits].map((channel) => `${channel}${channel}`).join('') : digits;
    return [0, 2, 4].map((offset) => Number.parseInt(full.slice(offset, offset + 2), 16)) as [number, number, number];
  }
  const fn = functionName(token);
  if (fn && (fn.name === 'rgb' || fn.name === 'rgba')) {
    const parts = splitTopLevel(fn.inner, ',').flatMap((part) => splitTopLevel(part, ' '));
    if (parts.length < 3) return null;
    const channels = parts.slice(0, 3).map((part) => Number.parseFloat(part));
    if (channels.some((channel) => Number.isNaN(channel))) return null;
    const alpha = parts[3] === undefined ? 1 : Number.parseFloat(parts[3]);
    if (Number.isNaN(alpha) || alpha < 1) return null;
    return channels.map((channel) => Math.min(255, Math.max(0, channel))) as [number, number, number];
  }
  const named: Record<string, [number, number, number]> = {
    white: [255, 255, 255],
    black: [0, 0, 0],
    red: [255, 0, 0],
    green: [0, 128, 0],
    blue: [0, 0, 255],
    gray: [128, 128, 128],
    grey: [128, 128, 128],
    silver: [192, 192, 192],
    yellow: [255, 255, 0],
    orange: [255, 165, 0],
    purple: [128, 0, 128],
    pink: [255, 192, 203],
    brown: [165, 42, 42],
    cyan: [0, 255, 255],
    magenta: [255, 0, 255],
    navy: [0, 0, 128],
    teal: [0, 128, 128],
    olive: [128, 128, 0],
    lime: [0, 255, 0],
    maroon: [128, 0, 0],
    aqua: [0, 255, 255],
    fuchsia: [255, 0, 255],
  };
  return named[token.toLowerCase()] ?? null;
}

function relativeLuminance([r, g, b]: [number, number, number]) {
  const channel = (value: number) => {
    const ratio = value / 255;
    return ratio <= 0.04045 ? ratio / 12.92 : ((ratio + 0.055) / 1.055) ** 2.4;
  };
  return channel(r) * 0.2126 + channel(g) * 0.7152 + channel(b) * 0.0722;
}

export function contrastRatio(foreground: [number, number, number], background: [number, number, number]) {
  const first = relativeLuminance(foreground);
  const second = relativeLuminance(background);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

function parseHex(value: string): [number, number, number] | null {
  if (!/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value)) return null;
  const digits = value.slice(1);
  const full = digits.length === 3 ? [...digits].map((channel) => `${channel}${channel}`).join('') : digits;
  return [0, 2, 4].map((offset) => Number.parseInt(full.slice(offset, offset + 2), 16)) as [number, number, number];
}

function checkShadow(component: string): string | null {
  if (component === 'none') return null;
  const tokens = splitTopLevel(component, ' ');
  let lengths = 0;
  for (const token of tokens) {
    if (token === 'inset') continue;
    if (lengths < 4) {
      const problem = checkLength(token, 400);
      if (!problem) {
        lengths += 1;
        continue;
      }
    }
    const colorProblem = checkColor(token);
    if (colorProblem) return `阴影 ${component} 内的 ${token} 不合法：${colorProblem}`;
  }
  if (lengths < 2) return `阴影 ${component} 至少需要两个长度`;
  return null;
}

function checkFilter(component: string): string | null {
  const tokens = splitTopLevel(component, ' ');
  if (tokens.length === 1 && tokens[0] === 'none') return null;
  for (const token of tokens) {
    if (isVarReference(token)) continue;
    const fn = functionName(token);
    if (!fn || !FILTER_FUNCTIONS.has(fn.name)) return `滤镜 ${token} 不受支持`;
    const inner = fn.inner.trim();
    if (fn.name === 'blur') {
      const problem = checkLength(inner, 200);
      if (problem) return `滤镜 ${token} 不合法：${problem}`;
      continue;
    }
    if (fn.name === 'hue-rotate') {
      if (!/^-?\d+(\.\d+)?deg$/.test(inner)) return `滤镜 ${token} 的角度不合法`;
      continue;
    }
    if (!/^\d+(\.\d+)?%$/.test(inner)) return `滤镜 ${token} 的百分比不合法`;
  }
  return null;
}

function checkTransition(component: string): string | null {
  const tokens = splitTopLevel(component, ' ');
  if (tokens.length < 2 || tokens.length > 3) return `过渡 ${component} 需要属性、时长与可选的缓动`;
  if (!TRANSITION_PROPERTIES.has(tokens[0] ?? '')) return `过渡属性 ${tokens[0]} 不受支持`;
  if (!/^\d+(\.\d+)?(ms|s)$/.test(tokens[1] ?? '')) return `过渡时长 ${tokens[1]} 不合法`;
  const easing = tokens[2];
  if (easing === undefined) return null;
  if (EASING_KEYWORDS.has(easing) || isVarReference(easing)) return null;
  const fn = functionName(easing);
  if (fn && fn.name === 'cubic-bezier' && /^[\d\s.,]+$/.test(fn.inner)) return null;
  return `过渡缓动 ${easing} 不合法`;
}

function checkFontFamily(component: string): string | null {
  if (isVarReference(component)) return null;
  if (/^"[^"\\]+"$/.test(component) || /^'[^'\\]+'$/.test(component)) return null;
  if (GENERIC_FAMILIES.has(component.toLowerCase())) return null;
  if (/^[A-Za-z][A-Za-z0-9 -]*$/.test(component)) return null;
  return `字体 ${component} 不合法`;
}

function checkValue(kind: SlotValueKind, value: string, max: number | undefined): string | null {
  switch (kind) {
    case 'length': {
      const tokens = splitTopLevel(value, ' ');
      if (tokens.length !== 1) return `${value} 只能是单个长度`;
      return checkLength(tokens[0] ?? '', max);
    }
    case 'lengths': {
      const tokens = splitTopLevel(value, ' ');
      if (tokens.length < 1 || tokens.length > 4) return `${value} 需要一到四个长度`;
      for (const token of tokens) {
        const problem = checkLength(token, max);
        if (problem) return problem;
      }
      return null;
    }
    case 'color':
      return checkColor(value.trim());
    case 'borderStyle':
      return BORDER_STYLES.has(value.trim().toLowerCase()) ? null : `${value} 不是边框样式`;
    case 'shadow': {
      for (const component of splitTopLevel(value, ',')) {
        const problem = checkShadow(component);
        if (problem) return problem;
      }
      return null;
    }
    case 'filter':
      return checkFilter(value.trim());
    case 'transition': {
      for (const component of splitTopLevel(value, ',')) {
        const problem = checkTransition(component);
        if (problem) return problem;
      }
      return null;
    }
    case 'fontFamily': {
      for (const component of splitTopLevel(value, ',')) {
        const problem = checkFontFamily(component);
        if (problem) return problem;
      }
      return null;
    }
    case 'fontWeight': {
      const token = value.trim();
      if (FONT_WEIGHT_KEYWORDS.has(token)) return null;
      if (/^\d{3}$/.test(token) && Number(token) >= 100 && Number(token) <= 900) return null;
      return `${value} 不是字重`;
    }
    case 'lineHeight': {
      const token = value.trim();
      if (token === 'normal') return null;
      if (NUMBER_PATTERN.test(token)) {
        const ratio = Number.parseFloat(token);
        return ratio >= 0 && ratio <= 10 ? null : `行高 ${value} 超出范围`;
      }
      return checkLength(token, 400);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateTokens(mode: ThemeMode, input: unknown, allowBoxSize: boolean, issues: string[]) {
  if (!isRecord(input)) {
    issues.push(`${mode} 模式的令牌必须是对象。`);
    return {} as ThemeTokens;
  }
  const tokens: ThemeTokens = {};
  for (const [name, value] of Object.entries(input)) {
    if (!TOKEN_NAME_PATTERN.test(name)) {
      issues.push(`令牌名 ${name} 不受支持，只接受 --animal- 与 --moni- 前缀的小写名称。`);
      continue;
    }
    if (typeof value !== 'string' || !value.trim()) {
      issues.push(`令牌 ${name} 必须是非空字符串。`);
      continue;
    }
    if (FORBIDDEN_IN_TOKEN.test(value) || /!important|expression\(|javascript:/i.test(value)) {
      issues.push(`令牌 ${name} 的取值包含不允许的构造：${value}`);
      continue;
    }
    if (!allowBoxSize && isBoxSizeToken(name)) {
      issues.push(`令牌 ${name} 会改变盒尺寸，主题声明 allowBoxSize 之后才能设置。`);
      continue;
    }
    tokens[name as keyof ThemeTokens] = value.trim();
  }
  return tokens;
}

function validateTooltip(tokens: ThemeTokens, mode: ThemeMode, issues: string[]) {
  const background = tokens[TOOLTIP_TOKENS.background];
  const foreground = tokens[TOOLTIP_TOKENS.foreground];
  if (!background || !foreground) {
    issues.push(`${mode} 模式必须提供提示气泡的 ${TOOLTIP_TOKENS.background} 与 ${TOOLTIP_TOKENS.foreground}。`);
    return;
  }
  const backgroundColor = parseHex(background);
  const foregroundColor = parseHex(foreground);
  if (!backgroundColor || !foregroundColor) {
    issues.push(`${mode} 模式的提示气泡颜色必须使用十六进制格式，收到 ${background} 与 ${foreground}。`);
    return;
  }
  const ratio = contrastRatio(foregroundColor, backgroundColor);
  if (ratio < MINIMUM_CONTRAST) {
    issues.push(`${mode} 模式的提示气泡对比度为 ${ratio.toFixed(2)}，必须达到 ${MINIMUM_CONTRAST}。`);
  }
}

function validateSlots(input: unknown, allowBoxSize: boolean, issues: string[]) {
  const slots: Record<string, Record<string, string>> = {};
  if (input === undefined) return slots;
  if (!isRecord(input)) {
    issues.push('slots 必须是对象。');
    return slots;
  }
  for (const [key, declarations] of Object.entries(input)) {
    const parsed = parseSlotKey(key);
    if (!parsed) {
      issues.push(`部件键 ${key} 不受支持，合法写法是 部件、部件:变体、部件:状态 或 部件:变体:状态。`);
      continue;
    }
    if (!isRecord(declarations)) {
      issues.push(`部件 ${key} 的声明必须是属性到取值的对象。`);
      continue;
    }
    const definition: SlotDefinition = SLOTS[parsed.slot];
    const accepted: Record<string, string> = {};
    for (const [property, value] of Object.entries(declarations)) {
      if (!(property in SLOT_PROPERTIES)) {
        issues.push(`部件 ${key} 不支持属性 ${property}。`);
        continue;
      }
      const propertyName = property as SlotPropertyName;
      if (!definition.properties.includes(propertyName)) {
        issues.push(`部件 ${key} 不支持属性 ${property}，可用属性：${definition.properties.join('、')}。`);
        continue;
      }
      const propertyDefinition: SlotPropertyDefinition = SLOT_PROPERTIES[propertyName];
      if (propertyDefinition.group === 'box' && !allowBoxSize) {
        issues.push(`部件 ${key} 的属性 ${property} 会改变盒尺寸，主题声明 allowBoxSize 之后才能设置。`);
        continue;
      }
      if (typeof value !== 'string' || !value.trim()) {
        issues.push(`部件 ${key} 的属性 ${property} 必须是非空字符串。`);
        continue;
      }
      const trimmed = value.trim();
      if (FORBIDDEN_IN_SLOT_VALUE.test(trimmed) || !isBalanced(trimmed)) {
        issues.push(`部件 ${key} 的属性 ${property} 的取值包含不允许的构造：${trimmed}`);
        continue;
      }
      const problem = checkValue(propertyDefinition.kind, trimmed, propertyDefinition.max);
      if (problem) {
        issues.push(`部件 ${key} 的属性 ${property}：${problem}`);
        continue;
      }
      accepted[property] = trimmed;
    }
    const foreground = resolveColor(accepted.color ?? '');
    const background = resolveColor(accepted.backgroundColor ?? '');
    if (foreground && background) {
      const ratio = contrastRatio(foreground, background);
      if (ratio < MINIMUM_CONTRAST) {
        issues.push(`部件 ${key} 的文字与底色对比度为 ${ratio.toFixed(2)}，必须达到 ${MINIMUM_CONTRAST}。`);
      }
    }
    slots[key] = accepted;
  }
  return slots;
}

function validateEffects(input: unknown, issues: string[]): { pointerLight: boolean } {
  if (input === undefined) return { pointerLight: false };
  if (!isRecord(input)) {
    issues.push('effects 必须是对象。');
    return { pointerLight: false };
  }
  for (const key of Object.keys(input)) {
    if (key !== 'pointerLight') issues.push(`effects 不支持开关 ${key}。`);
  }
  const pointerLight = input.pointerLight;
  if (pointerLight !== undefined && typeof pointerLight !== 'boolean') {
    issues.push('effects.pointerLight 必须是布尔值。');
    return { pointerLight: false };
  }
  return { pointerLight: pointerLight === true };
}

/**
 * 校验主题清单并返回规范化结果；任何一条规则不满足都抛出 ThemeValidationError。
 * `base` 是应用提供的基础令牌，提示气泡的对比度在基础令牌与主题令牌合并之后检查；
 * 没有基础令牌时主题必须自己提供提示气泡颜色。
 */
export function validateThemeManifest(input: unknown, options: { base?: Record<ThemeMode, ThemeTokens> } = {}): ValidatedTheme {
  if (!isRecord(input)) throw new ThemeValidationError('未命名', ['主题清单必须是对象。']);
  const label = typeof input.label === 'string' && input.label.trim() ? input.label.trim() : String(input.id ?? '未命名');
  const issues: string[] = [];
  const apiVersion = input.apiVersion;
  if (apiVersion !== 1 && apiVersion !== 2) {
    throw new ThemeValidationError(label, [`apiVersion 必须是 1 或 2，收到 ${JSON.stringify(apiVersion)}。`]);
  }
  if (typeof input.id !== 'string' || !THEME_ID_PATTERN.test(input.id)) {
    issues.push(`主题标识 ${JSON.stringify(input.id)} 无效，只接受小写字母开头的字母、数字与连字符，插件主题使用 插件:主题。`);
  }
  if (typeof input.label !== 'string' || !input.label.trim()) issues.push('主题必须提供显示名称。');
  if (apiVersion === 1 && (input.slots !== undefined || input.allowBoxSize !== undefined || input.effects !== undefined)) {
    issues.push('apiVersion 1 的主题只提供令牌，slots、allowBoxSize 与 effects 需要 apiVersion 2。');
  }
  const allowBoxSize = apiVersion === 2 && input.allowBoxSize === true;
  if (apiVersion === 2 && input.allowBoxSize !== undefined && typeof input.allowBoxSize !== 'boolean') {
    issues.push('allowBoxSize 必须是布尔值。');
  }
  const tokens = {} as Record<ThemeMode, ThemeTokens>;
  for (const mode of ['light', 'dark'] as const) {
    tokens[mode] = validateTokens(mode, input.tokens && isRecord(input.tokens) ? input.tokens[mode] : undefined, apiVersion === 1 || allowBoxSize, issues);
    validateTooltip({ ...(options.base?.[mode] ?? {}), ...tokens[mode] }, mode, issues);
  }
  const slots = apiVersion === 2 ? validateSlots(input.slots, allowBoxSize, issues) : {};
  const effects = apiVersion === 2 ? validateEffects(input.effects, issues) : { pointerLight: false };
  if (issues.length > 0) throw new ThemeValidationError(label, issues);
  return {
    apiVersion,
    id: input.id as string,
    label: (input.label as string).trim(),
    tokens: { light: Object.freeze({ ...tokens.light }), dark: Object.freeze({ ...tokens.dark }) },
    slots: Object.freeze(Object.fromEntries(Object.entries(slots).map(([key, value]) => [key, Object.freeze({ ...value })]))),
    allowBoxSize,
    effects: Object.freeze(effects),
  };
}
