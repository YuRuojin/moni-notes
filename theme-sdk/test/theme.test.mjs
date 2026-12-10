import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SLOT_NAMES,
  ThemeValidationError,
  assertSlotSelectors,
  compileSlotStylesheet,
  slotKeys,
  themeManifestSchema,
  validateThemeManifest,
} from '../dist/index.js';

const tokens = {
  light: {
    '--animal-bg-color': '#ffffff',
    '--animal-text-color': '#0b0b0f',
    '--moni-tooltip-bg': '#0b0b0f',
    '--moni-tooltip-text': '#ffffff',
  },
  dark: {
    '--animal-bg-color': '#000000',
    '--animal-text-color': '#f5f5f7',
    '--moni-tooltip-bg': '#f5f5f7',
    '--moni-tooltip-text': '#0b0b0f',
  },
};

const manifest = (extra = {}) => ({ apiVersion: 2, id: 'demo', label: '示例', tokens, ...extra });

const selectors = Object.fromEntries(
  slotKeys()
    .filter((key) => key.split(':').length <= 2)
    .map((key) => [key, [`[data-slot='${key.replace(':', '-')}']`]]),
);

function issuesOf(input) {
  try {
    validateThemeManifest(input);
  } catch (error) {
    assert.ok(error instanceof ThemeValidationError);
    return error.issues;
  }
  assert.fail('清单应当被拒绝');
}

test('第一版主题只提供令牌', () => {
  const theme = validateThemeManifest({ apiVersion: 1, id: 'demo', label: '示例', tokens });
  assert.equal(theme.apiVersion, 1);
  assert.deepEqual(theme.slots, {});
  assert.equal(theme.allowBoxSize, false);
  assert.equal(theme.effects.pointerLight, false);
});

test('第一版主题不允许携带部件声明', () => {
  const issues = issuesOf({ apiVersion: 1, id: 'demo', label: '示例', tokens, slots: { button: { borderRadius: '10px' } } });
  assert.ok(issues.some((issue) => issue.includes('apiVersion 1')));
});

test('光效开关只接受契约里的布尔值', () => {
  const enabled = validateThemeManifest(manifest({ effects: { pointerLight: true } }));
  assert.equal(enabled.effects.pointerLight, true);
  assert.equal(validateThemeManifest(manifest()).effects.pointerLight, false);
  assert.ok(issuesOf(manifest({ effects: { glow: true } })).some((issue) => issue.includes('不支持开关')));
  assert.ok(issuesOf(manifest({ effects: { pointerLight: 'yes' } })).some((issue) => issue.includes('布尔值')));
  assert.ok(issuesOf(manifest({ effects: true })).some((issue) => issue.includes('effects 必须是对象')));
  assert.ok(issuesOf({ apiVersion: 1, id: 'demo', label: '示例', tokens, effects: { pointerLight: true } }).some((issue) => issue.includes('apiVersion 1')));
});

test('部件声明编译成限定在主题标识之下且带 important 的样式表', () => {
  const theme = validateThemeManifest(manifest({
    slots: {
      'button:primary:hover': { backgroundColor: 'rgba(11, 11, 15, 0.9)' },
      button: { borderRadius: '10px', boxShadow: '0 1px 2px rgba(11, 11, 15, 0.08)' },
      'button:primary': { borderColor: '#0b0b0f' },
    },
  }));
  const css = compileSlotStylesheet(theme, selectors);
  const lines = css.split('\n');
  assert.equal(lines.length, 3);
  assert.ok(lines[0].startsWith(":root[data-accent='demo'] [data-slot='button'] { border-radius: 10px !important;"));
  assert.ok(lines[1].startsWith(":root[data-accent='demo'] [data-slot='button-primary'] { border-color: #0b0b0f !important; }"));
  assert.ok(lines[2].startsWith(":root[data-accent='demo'] [data-slot='button-primary']:hover { background-color: rgba(11, 11, 15, 0.9) !important; }"));
});

test('盒尺寸属性与令牌需要 allowBoxSize', () => {
  const blocked = issuesOf(manifest({ slots: { button: { height: '44px' } } }));
  assert.ok(blocked.some((issue) => issue.includes('会改变盒尺寸')));
  const blockedToken = issuesOf(manifest({ tokens: { ...tokens, light: { ...tokens.light, '--animal-border-width': '1px' } } }));
  assert.ok(blockedToken.some((issue) => issue.includes('--animal-border-width')));
  const allowed = validateThemeManifest(manifest({
    allowBoxSize: true,
    tokens: { ...tokens, light: { ...tokens.light, '--animal-font-family': 'Inter, sans-serif' } },
    slots: { button: { height: '44px', fontFamily: 'Inter, sans-serif' } },
  }));
  assert.equal(allowed.allowBoxSize, true);
  assert.equal(allowed.slots.button?.height, '44px');
});

test('部件键、变体与状态必须来自契约', () => {
  assert.ok(issuesOf(manifest({ slots: { 'button:unknown': { borderRadius: '8px' } } })).some((issue) => issue.includes('部件键')));
  assert.ok(issuesOf(manifest({ slots: { 'panel:hover': { borderRadius: '8px' } } })).some((issue) => issue.includes('部件键')));
  assert.ok(issuesOf(manifest({ slots: { 'selection:hover': { color: '#000000' } } })).some((issue) => issue.includes('部件键')));
  assert.ok(issuesOf(manifest({ slots: { button: { width: '10px' } } })).some((issue) => issue.includes('不支持属性')));
  assert.ok(issuesOf(manifest({ slots: { selection: { borderRadius: '8px' } } })).some((issue) => issue.includes('不支持属性')));
});

test('取值语法拒绝注入构造与越界长度', () => {
  assert.ok(issuesOf(manifest({ slots: { button: { backgroundColor: 'red; position: fixed' } } })).some((issue) => issue.includes('不允许的构造')));
  assert.ok(issuesOf(manifest({ slots: { button: { backgroundColor: 'url(https://example.com/a.png)' } } })).some((issue) => issue.includes('不允许的构造')));
  assert.ok(issuesOf(manifest({ slots: { button: { boxShadow: '0 0 0 0 transparent !important' } } })).some((issue) => issue.includes('不允许的构造')));
  assert.ok(issuesOf(manifest({ slots: { button: { borderRadius: '1200px' } } })).some((issue) => issue.includes('超过上限')));
  assert.ok(issuesOf(manifest({ slots: { button: { borderRadius: 'calc(10px' } } })).some((issue) => issue.includes('不允许的构造')));
  assert.ok(issuesOf(manifest({ slots: { button: { borderRadius: '10' } } })).some((issue) => issue.includes('不是长度')));
  assert.ok(issuesOf(manifest({ slots: { panel: { backdropFilter: 'blur(12px) drop-shadow(0 0 4px #000)' } } })).some((issue) => issue.includes('不受支持')));
  assert.ok(issuesOf(manifest({ slots: { button: { transition: 'position 200ms ease' } } })).some((issue) => issue.includes('不受支持')));
});

test('合法取值通过校验', () => {
  const theme = validateThemeManifest(manifest({
    slots: {
      panel: { backdropFilter: 'blur(24px) saturate(180%)', backgroundColor: 'color-mix(in srgb, #ffffff 80%, transparent)' },
      button: {
        borderRadius: 'var(--moni-radius-md)',
        boxShadow: 'inset 0 1px 0 0 rgba(255, 255, 255, 0.7), 0 1px 2px rgba(11, 11, 15, 0.06)',
        transition: 'background-color 200ms cubic-bezier(0.16, 1, 0.3, 1), box-shadow 120ms ease-out',
        outlineOffset: 'calc(2px + 1px)',
      },
      'field:focus': { outlineColor: 'currentColor' },
    },
  }));
  assert.equal(Object.keys(theme.slots).length, 3);
});

test('提示气泡与部件文字的对比度必须达标', () => {
  const low = issuesOf({ ...manifest(), tokens: { ...tokens, light: { ...tokens.light, '--moni-tooltip-text': '#777777' } } });
  assert.ok(low.some((issue) => issue.includes('提示气泡对比度')));
  const notHex = issuesOf({ ...manifest(), tokens: { ...tokens, light: { ...tokens.light, '--moni-tooltip-bg': 'rgba(0, 0, 0, 0.9)' } } });
  assert.ok(notHex.some((issue) => issue.includes('十六进制')));
  const slot = issuesOf(manifest({ slots: { tooltip: { color: '#8a8a8a', backgroundColor: '#ffffff' } } }));
  assert.ok(slot.some((issue) => issue.includes('对比度')));
  const translucent = validateThemeManifest(manifest({ slots: { tooltip: { color: '#8a8a8a', backgroundColor: 'rgba(255, 255, 255, 0.5)' } } }));
  assert.equal(translucent.slots.tooltip?.color, '#8a8a8a');
});

test('令牌名与主题标识受契约约束', () => {
  assert.ok(issuesOf({ ...manifest(), id: 'Demo Theme' }).some((issue) => issue.includes('主题标识')));
  assert.ok(issuesOf(manifest({ tokens: { ...tokens, light: { ...tokens.light, '--other-color': '#ffffff' } } })).some((issue) => issue.includes('令牌名')));
  assert.ok(issuesOf(manifest({ tokens: { ...tokens, light: { ...tokens.light, '--animal-bg-color': '#fff; color: red' } } })).some((issue) => issue.includes('不允许的构造')));
  assert.equal(validateThemeManifest({ ...manifest(), id: 'plugin:demo' }).id, 'plugin:demo');
});

test('基础令牌补齐提示气泡颜色', () => {
  const withoutTooltip = {
    apiVersion: 2,
    id: 'demo',
    label: '示例',
    tokens: { light: { '--animal-bg-color': '#ffffff' }, dark: { '--animal-bg-color': '#000000' } },
  };
  assert.ok(issuesOf(withoutTooltip).some((issue) => issue.includes('提示气泡')));
  const theme = validateThemeManifest(withoutTooltip, { base: tokens });
  assert.equal(theme.id, 'demo');
});

test('适配层必须覆盖契约里的每个部件与变体', () => {
  assert.doesNotThrow(() => assertSlotSelectors(selectors));
  const incomplete = { ...selectors };
  delete incomplete['button:danger'];
  assert.throws(() => assertSlotSelectors(incomplete), /button:danger/);
  assert.throws(() => assertSlotSelectors({ ...selectors, 'button:extra': ['.x'] }), /不受支持的部件键/);
});

test('JSON Schema 覆盖全部部件键', () => {
  const schema = themeManifestSchema();
  const declared = Object.keys(schema.properties.slots.properties);
  assert.deepEqual(declared.sort(), slotKeys().sort());
  assert.equal(SLOT_NAMES.length, 15);
  assert.deepEqual(schema.properties.apiVersion.enum, [1, 2]);
  assert.deepEqual(Object.keys(schema.properties.effects.properties), ['pointerLight']);
});
