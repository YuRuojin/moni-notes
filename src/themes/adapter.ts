// 主题适配层：语义部件到选择器的映射。
// 组件库的类名带哈希，应用自己的部件用 data-slot 标注，这里是唯一知道这些选择器的地方。
// 主题与外部 Agent 只针对部件名声明造型，组件库升级或界面结构改动只需要改这一份映射。

import { assertSlotSelectors, type SlotSelectors } from '@moni-notes/theme-sdk';

export const slotSelectors: SlotSelectors = {
  panel: ["[data-slot='panel']"],
  'panel:sidebar': ["[data-slot='panel'][data-panel='sidebar']"],
  'panel:info': ["[data-slot='panel'][data-panel='info']"],
  tab: ["[data-slot='tab']"],
  'tab:selected': ["[data-slot='tab'].is-active"],
  tree: ["[data-slot='tree-item']"],
  'tree:selected': ["[data-slot='tree-item'].is-selected"],
  content: ["[data-slot='content']"],
  toolbar: ["[data-slot='toolbar']"],
  button: ["[class*='animal-btn-']:not([class*='animal-btn-icon-'])"],
  'button:primary': ["[class*='animal-btn-primary-']"],
  'button:default': ["[class*='animal-btn-default-']"],
  'button:text': ["[class*='animal-btn-text-']"],
  'button:danger': ["[class*='animal-btn-danger-']"],
  field: ["[class*='animal-wrapper-']:has(> [class*='animal-input-'])", "[data-slot='field']"],
  'field:error': ["[class*='animal-wrapper-'][class*='animal-wrapper-error-']:has(> [class*='animal-input-'])"],
  'field:warning': ["[class*='animal-wrapper-'][class*='animal-wrapper-warning-']:has(> [class*='animal-input-'])"],
  switch: ["[class*='animal-switch-']"],
  'switch:checked': ["[class*='animal-switch-checked-']"],
  card: ["[class*='animal-card-']"],
  dialog: ["[data-slot='dialog']"],
  'dialog:settings': ["[data-slot='dialog'].app-dialog-settings"],
  popover: ["[data-slot='popover']"],
  notification: ["[class*='animal-notification-']"],
  'notification:info': ["[class*='animal-notification-'][class*='animal-type-info-']"],
  'notification:success': ["[class*='animal-notification-'][class*='animal-type-success-']"],
  'notification:warning': ["[class*='animal-notification-'][class*='animal-type-warning-']"],
  'notification:error': ["[class*='animal-notification-'][class*='animal-type-error-']"],
  tooltip: ["[data-slot='tooltip']"],
  selection: ['*::selection'],
  scrollbar: ["[data-slot='scrollbar']"],
  'scrollbar:thumb': ["[data-slot='scrollbar-thumb']"],
  'scrollbar:track': ["[data-slot='scrollbar-track']"],
};

// 契约里的每个部件与变体都必须有选择器，缺一即在启动时失败
assertSlotSelectors(slotSelectors);

/**
 * 指针光效落在这几类表面上：顶栏、面板、标签页栏、工具条、对话框、浮层与启动器卡片。
 * 内容页不参与，正文区域保持稳定的阅读背景。
 */
export const lightSurfaceSelectors = [
  '.topbar',
  '.workspace-sidebar',
  '.quick-rail',
  '.right-panel',
  '.document-tabs-bar',
  "[data-slot='toolbar']",
  '.app-dialog-bubble',
  "[data-slot='popover']",
  '.animated-select-content',
  '.launcher-card',
] as const;
