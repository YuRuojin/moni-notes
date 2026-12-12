import { execFileSync, spawn } from 'node:child_process';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootUrl = new URL('../', import.meta.url);
const root = fileURLToPath(rootUrl);
const [platform, action, ...args] = process.argv.slice(2);
if (!platform || !action) throw new Error('请提供平台与操作。');

const isMobile = platform === 'android' || platform === 'ios';
if (!isMobile && platform !== 'windows' && platform !== 'linux') throw new Error(`不支持的平台：${platform}`);
if (platform === 'linux' && process.platform !== 'linux') throw new Error('Linux 构建需要在 Linux 环境中运行。');
if (platform === 'ios' && process.platform !== 'darwin') throw new Error('iOS 原生工程创建与构建需要在安装 Xcode 的 macOS 环境中运行。');

const tauri = fileURLToPath(new URL('node_modules/@tauri-apps/cli/tauri.js', rootUrl));
const command = platform === 'windows' ? fileURLToPath(new URL('scripts/desktop.mjs', rootUrl)) : tauri;
const commandArgs = platform === 'windows' ? [action] : isMobile ? [platform, action, ...args] : [action, '--config', `apps/${platform}/tauri.conf.json`, ...args];
const toolchain = 'stable-x86_64-pc-windows-msvc';
const environment = { ...process.env };
if (process.platform === 'win32') {
  const rustupDir = join(process.env.USERPROFILE ?? '', '.cargo', 'bin');
  const rustup = join(rustupDir, 'rustup.exe');
  const rustBin = dirname(execFileSync(rustup, ['which', 'rustc', '--toolchain', toolchain], { encoding: 'utf8' }).trim());
  environment.PATH = [rustupDir, rustBin, environment.PATH ?? ''].join(delimiter);
  environment.RUSTUP_TOOLCHAIN = toolchain;
}
const child = spawn(process.execPath, [command, ...commandArgs], { cwd: root, env: environment, stdio: 'inherit' });
child.on('error', (error) => { throw error; });
child.on('exit', (code) => { process.exitCode = code ?? 1; });
