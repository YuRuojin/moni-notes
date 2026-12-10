import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { builtInThemes, coreThemeTokens } from './src/themes/builtins';
import type { ThemeMode, ThemeTokenName, ThemeTokens } from './src/themes/types';

const projectRoot = process.cwd();

type SplashVariable = '--splash-bg' | '--splash-text' | '--splash-text-secondary' | '--splash-accent' | '--splash-accent-soft' | '--splash-on-accent' | '--splash-border' | '--splash-surface';

// 开屏界面的颜色全部来自主题令牌：每个内置主题都输出整套开屏变量，
// 主题覆盖了核心令牌（例如界面底色）时开屏界面跟随主题；插件主题在构建期不可见，沿用核心取值
const splashSource: Record<SplashVariable, ThemeTokenName> = {
  '--splash-bg': '--animal-bg-color',
  '--splash-text': '--animal-text-color',
  '--splash-text-secondary': '--animal-text-color-secondary',
  '--splash-accent': '--animal-primary-color-active',
  '--splash-accent-soft': '--animal-primary-color-bg',
  '--splash-on-accent': '--moni-on-accent',
  '--splash-border': '--animal-border-color',
  '--splash-surface': '--animal-bg-color-secondary',
};

const splashVariables = Object.keys(splashSource) as SplashVariable[];

function tokenValue(tokens: ThemeTokens, name: ThemeTokenName) {
  const value = tokens[name];
  if (!value) throw new Error(`主题令牌 ${name} 缺少取值，开屏界面无法生成配色。`);
  return value;
}

function splashRule(selector: string, tokens: ThemeTokens, variables: SplashVariable[]) {
  const declarations = variables.map((variable) => `${variable}:${tokenValue(tokens, splashSource[variable])};`).join('');
  return `${selector}{${declarations}}`;
}

function splashPalette() {
  const defaultTheme = builtInThemes[0];
  if (!defaultTheme) throw new Error('没有内置主题，开屏界面无法生成配色。');
  const rules: string[] = [];
  for (const mode of ['light', 'dark'] as ThemeMode[]) {
    const selector = mode === 'light' ? '#moni-splash' : `[data-theme='${mode}'] #moni-splash`;
    rules.push(splashRule(selector, { ...coreThemeTokens[mode], ...defaultTheme.tokens[mode] }, splashVariables));
  }
  for (const theme of builtInThemes) {
    for (const mode of ['light', 'dark'] as ThemeMode[]) {
      const selector = mode === 'light'
        ? `[data-accent='${theme.id}'] #moni-splash`
        : `[data-theme='${mode}'][data-accent='${theme.id}'] #moni-splash`;
      rules.push(splashRule(selector, { ...coreThemeTokens[mode], ...theme.tokens[mode] }, splashVariables));
    }
  }
  return rules.join('');
}

/** 原生窗口在网页首帧之前显示的底色必须与开屏界面的背景一致，两者来自同一份令牌。 */
function assertShellBackground() {
  const source = readFileSync(resolve(projectRoot, 'src-tauri/src/startup.rs'), 'utf8');
  const constant = (name: string) => {
    const match = new RegExp(`${name}: &str = "(#[0-9a-f]{6})"`).exec(source);
    if (!match) throw new Error(`src-tauri/src/startup.rs 中找不到常量 ${name}。`);
    return match[1].toLowerCase();
  };
  const core = {
    light: constant('SHELL_BACKGROUND_LIGHT'),
    dark: constant('SHELL_BACKGROUND_DARK'),
  };
  for (const mode of ['light', 'dark'] as ThemeMode[]) {
    const token = tokenValue(coreThemeTokens[mode], '--animal-bg-color').toLowerCase();
    if (core[mode] !== token) {
      throw new Error(`原生窗口底色 ${core[mode]} 与主题令牌 --animal-bg-color（${mode}：${token}）不一致。`);
    }
  }
  // 覆盖了核心底色的主题在 Rust 里单独声明窗口底色，这里逐个核对
  const declared = new Map<string, { light: string; dark: string }>();
  for (const match of source.matchAll(/\("([a-z][a-z0-9-]*)", "(#[0-9a-f]{6})", "(#[0-9a-f]{6})"\)/g)) {
    declared.set(match[1], { light: match[2].toLowerCase(), dark: match[3].toLowerCase() });
  }
  for (const theme of builtInThemes) {
    for (const mode of ['light', 'dark'] as ThemeMode[]) {
      const token = tokenValue({ ...coreThemeTokens[mode], ...theme.tokens[mode] }, '--animal-bg-color').toLowerCase();
      const shell = declared.get(theme.id)?.[mode] ?? core[mode];
      if (shell !== token) {
        throw new Error(`主题「${theme.id}」的原生窗口底色 ${shell} 与主题令牌 --animal-bg-color（${mode}：${token}）不一致。`);
      }
    }
  }
  for (const id of declared.keys()) {
    if (!builtInThemes.some((theme) => theme.id === id)) {
      throw new Error(`src-tauri/src/startup.rs 声明了未注册主题 ${id} 的窗口底色。`);
    }
  }
}

/**
 * 应用的内容安全策略只允许同源脚本与一段内联启动脚本。内联启动脚本在页面的任何绘制之前应用启动偏好，
 * 并且在应用脚本没有加载时显示失败与恢复操作，因此它不依赖任何网络请求。
 * 它以内容哈希获得许可：这里重新计算最终页面中这段脚本的哈希，与 tauri.conf.json 中登记的哈希比较。
 * 构建产物中不允许出现其他内联脚本，策略会阻止它们运行。
 */
function assertInlineBootScript(html: string, { production }: { production: boolean }) {
  const inline = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)].filter((script) => !/\bsrc=/.test(script[1]));
  const boot = inline.find((script) => /\bid="moni-boot"/.test(script[1]));
  if (!boot) throw new Error('index.html 中没有内联启动脚本 moni-boot。');
  if (production && inline.length > 1) {
    throw new Error(`页面中出现了内联启动脚本之外的内联脚本（共 ${inline.length} 段），内容安全策略会阻止它们运行。`);
  }
  const digest = `'sha256-${createHash('sha256').update(boot[2]).digest('base64')}'`;
  const config = JSON.parse(readFileSync(resolve(projectRoot, 'src-tauri/tauri.conf.json'), 'utf8')) as { app?: { security?: { csp?: string } } };
  const scriptSource = /script-src ([^;]*)/.exec(config.app?.security?.csp ?? '')?.[1] ?? '';
  if (!scriptSource.split(/\s+/).includes(digest)) {
    throw new Error(`tauri.conf.json 的 script-src 没有登记内联启动脚本的哈希，请加入 ${digest}。`);
  }
}

function moniSplash(): Plugin {
  let production = false;
  return {
    name: 'moni-splash',
    config(_config, env) {
      production = env.command === 'build';
      assertShellBackground();
    },
    transformIndexHtml(html) {
      const logo = readFileSync(resolve(projectRoot, 'public/moni-notes.png')).toString('base64');
      const replacements: [string, string][] = [
        ['<!--moni-splash-palette-->', `<style id="moni-splash-palette">${splashPalette()}</style>`],
        ['__MONI_SPLASH_LOGO__', `data:image/png;base64,${logo}`],
        ['__MONI_SPLASH_THEME_COLOR__', tokenValue(coreThemeTokens.light, '--animal-bg-color')],
      ];
      let result = html;
      for (const [placeholder, value] of replacements) {
        if (!result.includes(placeholder)) throw new Error(`index.html 中找不到占位符 ${placeholder}。`);
        result = result.replace(placeholder, value);
      }
      assertInlineBootScript(result, { production });
      return result;
    },
  };
}

// 只有启动器与工作区才使用的库单独分块，首屏不加载编辑器、文档会话与界面组件库。
// 每个分块沿着包的 dependencies 展开为依赖闭包：分块之间只存在单向引用，不会形成循环分块。
// 排在前的分块优先取得共用的依赖，因此底层库在前；React 由入口分块持有，不参与任何分块。
const chunkGroups: [string, string[]][] = [
  ['editor-core', ['@codemirror/state', '@codemirror/view']],
  ['editor-language', ['@codemirror/language', '@codemirror/lang-markdown', '@codemirror/commands', '@codemirror/autocomplete', '@replit/codemirror-indentation-markers']],
  ['document-session', ['yjs', 'y-indexeddb', 'y-protocols']],
  ['motion', ['motion']],
  ['radix', ['@radix-ui/react-dialog', '@radix-ui/react-select', '@radix-ui/react-popover', '@radix-ui/react-tooltip']],
  ['island-ui', ['animal-island-ui']],
];

const entryOwnedPackages = new Set(['react', 'react-dom', 'scheduler', 'react-jsx-runtime']);

function packageOf(id: string) {
  const match = /node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)[\\/]/.exec(id);
  return match ? match[1].replace(/\\/g, '/') : '';
}

function chunkByPackage() {
  const assigned = new Map<string, string>();
  for (const [chunk, seeds] of chunkGroups) {
    const queue = [...seeds];
    while (queue.length > 0) {
      const name = queue.shift() as string;
      if (assigned.has(name) || entryOwnedPackages.has(name)) continue;
      assigned.set(name, chunk);
      const manifest = JSON.parse(readFileSync(resolve(projectRoot, 'node_modules', name, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
      queue.push(...Object.keys(manifest.dependencies ?? {}));
    }
  }
  return assigned;
}

const manualChunkByPackage = chunkByPackage();

export default defineConfig({
  plugins: [react(), moniSplash()],
  server: {
    port: 5173,
    strictPort: true,
    watch: {
      // 开发服务器只需要关注前端源码。Rust 工程、端到端测试的运行目录与本地工具目录包含大量与前端无关的文件，
      // 监视它们会占用目录句柄（测试中的仓库目录因此无法重命名），也会拖慢文件监视
      ignored: ['**/src-tauri/**', '**/.scratch/**', '**/.tooling/**', '**/.agents/**', '**/docs/**'],
    },
  },
  build: {
    rollupOptions: {
      output: {
        // 手动分块只包含明确指定的包及其依赖闭包。入口同样依赖的模块（React 等）留在入口分块中
        onlyExplicitManualChunks: true,
        manualChunks(id) {
          if (!id.includes('node_modules') || id.includes('.css')) return undefined;
          return manualChunkByPackage.get(packageOf(id));
        },
      },
    },
  },
});
