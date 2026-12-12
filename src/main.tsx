import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { installPluginSdk } from './plugins/plugin-sdk';
import { applyTheme, builtInThemes, installLightFx, listThemes, registerTheme } from './themes';
import { defaultSettings } from './settings/model';

builtInThemes.forEach(registerTheme);
installPluginSdk();
installLightFx();

// 页面脚本开始执行时先按启动配置应用主题，开屏界面被替换之前不出现另一种配色。
// 界面样式由启动器与工作区随各自的模块加载，开屏界面的首帧不等待样式文件
const boot = window.__MONI_BOOT__;
document.documentElement.dataset.platform = boot?.platform ?? 'windows';
const accent = boot && listThemes().some((theme) => theme.id === boot.accent) ? boot.accent : defaultSettings.appearance.accent;
// 低负载模式在首帧之前生效：装饰背景与背景滤镜不绘制，设置读取完成之后由应用再核对一次
if (boot?.lowPower) document.documentElement.dataset.lowPower = 'on';
applyTheme(accent, boot?.theme === 'dark' ? 'dark' : 'light');

createRoot(document.getElementById('moni-app')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
