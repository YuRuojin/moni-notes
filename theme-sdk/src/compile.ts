// 部件样式表编译器：把主题的部件声明编译成限定在主题标识之下的样式表。
// 选择器由应用的适配层提供，主题只提供属性与取值；声明一律带 !important，
// 组件库写死的规则与共享规则都不会盖过主题对自己造型的声明。

import { SLOT_PROPERTIES, SLOT_STATE_SUFFIX, SLOTS, SLOT_NAMES, parseSlotKey, type SlotDefinition, type SlotPropertyName, type ValidatedTheme } from './contract.js';

/** 部件到选择器的映射，键是 `部件` 或 `部件:变体`。 */
export type SlotSelectors = Readonly<Record<string, readonly string[]>>;

/** 适配层必须为契约里的每个部件与变体提供至少一个选择器，缺一即失败。 */
export function assertSlotSelectors(selectors: SlotSelectors) {
  const missing: string[] = [];
  for (const name of SLOT_NAMES) {
    const definition: SlotDefinition = SLOTS[name];
    for (const key of [name, ...definition.variants.map((variant) => `${name}:${variant}`)]) {
      const list = selectors[key];
      if (!list || list.length === 0) missing.push(key);
    }
  }
  if (missing.length > 0) throw new Error(`主题适配层缺少部件选择器：${missing.join('、')}`);
  for (const key of Object.keys(selectors)) {
    if (!parseSlotKey(key) || key.split(':').length > 2) throw new Error(`主题适配层包含不受支持的部件键：${key}`);
  }
}

function rank(key: string) {
  const parts = key.split(':').length;
  return parts === 1 ? 0 : parts === 2 ? (parseSlotKey(key)?.state ? 2 : 1) : 3;
}

/** 生成限定在 `:root[data-accent='<主题标识>']` 之下的样式表；没有部件声明时返回空字符串。 */
export function compileSlotStylesheet(theme: ValidatedTheme, selectors: SlotSelectors): string {
  const scope = `:root[data-accent='${theme.id}']`;
  const entries = Object.entries(theme.slots).sort(([left], [right]) => rank(left) - rank(right));
  const rules: string[] = [];
  for (const [key, declarations] of entries) {
    const parsed = parseSlotKey(key);
    if (!parsed) throw new Error(`部件键 ${key} 不受支持。`);
    const baseKey = parsed.variant ? `${parsed.slot}:${parsed.variant}` : parsed.slot;
    const base = selectors[baseKey];
    if (!base || base.length === 0) throw new Error(`主题适配层缺少部件 ${baseKey} 的选择器。`);
    const suffix = parsed.state ? SLOT_STATE_SUFFIX[parsed.state] : '';
    const selector = base.map((item) => `${scope} ${item}${suffix}`).join(', ');
    const body = Object.entries(declarations)
      .map(([property, value]) => `${SLOT_PROPERTIES[property as SlotPropertyName].css}: ${value} !important;`)
      .join(' ');
    rules.push(`${selector} { ${body} }`);
  }
  return rules.join('\n');
}
