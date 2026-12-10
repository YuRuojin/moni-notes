// 主题清单的 JSON Schema：外部 Agent 依据它生成清单，校验器与它读取同一份契约。

import {
  SLOTS,
  THEME_ID_PATTERN,
  TOKEN_NAME_PATTERN,
  parseSlotKey,
  slotKeys,
  type SlotPropertyName,
} from './contract.js';

function tokenSchema() {
  return {
    type: 'object',
    propertyNames: { pattern: TOKEN_NAME_PATTERN.source },
    additionalProperties: { type: 'string', minLength: 1 },
  };
}

function slotSchema(properties: readonly SlotPropertyName[]) {
  return {
    type: 'object',
    propertyNames: { enum: [...properties] },
    additionalProperties: { type: 'string', minLength: 1 },
  };
}

export function themeManifestSchema() {
  const slots: Record<string, unknown> = {};
  for (const key of slotKeys()) {
    const parsed = parseSlotKey(key);
    if (!parsed) continue;
    slots[key] = slotSchema(SLOTS[parsed.slot].properties);
  }
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: 'Moni Notes 主题清单',
    type: 'object',
    required: ['apiVersion', 'id', 'label', 'tokens'],
    additionalProperties: false,
    properties: {
      apiVersion: {
        description: '1 只提供令牌；2 额外提供 slots、allowBoxSize 与 effects。',
        enum: [1, 2],
      },
      id: {
        description: '小写字母开头的稳定标识；插件主题使用 插件:主题。',
        type: 'string',
        pattern: THEME_ID_PATTERN.source,
      },
      label: { description: '显示名称。', type: 'string', minLength: 1 },
      tokens: {
        description: '浅色与深色两套令牌，名称以 --animal- 或 --moni- 开头；必须包含十六进制格式的 --moni-tooltip-bg 与 --moni-tooltip-text。',
        type: 'object',
        required: ['light', 'dark'],
        additionalProperties: false,
        properties: { light: tokenSchema(), dark: tokenSchema() },
      },
      slots: {
        description: '语义部件的造型声明，键是 部件、部件:变体、部件:状态 或 部件:变体:状态。',
        type: 'object',
        additionalProperties: false,
        properties: slots,
      },
      allowBoxSize: {
        description: '是否允许改变盒尺寸的属性与令牌；缺省为 false。',
        type: 'boolean',
      },
      effects: {
        description: '主题申请的运行时光效；未声明的开关一律关闭。',
        type: 'object',
        additionalProperties: false,
        properties: {
          pointerLight: {
            description: '指针光效：应用把指针位置写进玻璃表面，样式表据此绘制跟随指针的高光。',
            type: 'boolean',
          },
        },
      },
    },
    allOf: [
      {
        if: { properties: { apiVersion: { const: 1 } }, required: ['apiVersion'] },
        then: { not: { anyOf: [{ required: ['slots'] }, { required: ['allowBoxSize'] }, { required: ['effects'] }] } },
      },
    ],
  };
}
