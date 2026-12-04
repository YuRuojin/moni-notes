import { listThemes, registerTheme } from '../themes/registry';

export const pluginSdk = Object.freeze({
  apiVersion: '1.0.0',
  themes: Object.freeze({
    register: registerTheme,
    list: listThemes,
  }),
});

declare global {
  interface Window {
    moniNotesPluginSdk: typeof pluginSdk;
  }
}

export function installPluginSdk() {
  window.moniNotesPluginSdk = pluginSdk;
}
