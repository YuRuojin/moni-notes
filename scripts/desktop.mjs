import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { basename, delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const toolchain = 'stable-x86_64-pc-windows-msvc';
const userProfile = process.env.USERPROFILE;
if (!userProfile) throw new Error('无法确定用户目录。');
const bundledRustup = join(userProfile, '.cargo', 'bin', 'rustup.exe');
const rustup = existsSync(bundledRustup) ? bundledRustup : 'rustup.exe';
const rustc = execFileSync(rustup, ['which', 'rustc', '--toolchain', toolchain], { encoding: 'utf8' }).trim();
const rustBin = dirname(rustc);

const vswhere = join(process.env['ProgramFiles(x86)'] ?? 'C:/Program Files (x86)', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
const visualStudio = execFileSync(vswhere, [
  '-latest',
  '-products',
  '*',
  '-requires',
  'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
  '-property',
  'installationPath',
], { encoding: 'utf8' }).trim();
if (!visualStudio) throw new Error('没有找到 Visual Studio C++ 构建组件。');

function latestDirectory(parent) {
  const entries = readdirSync(parent, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\d+\./.test(entry.name))
    .map((entry) => entry.name)
    .sort((left, right) => right.localeCompare(left, undefined, { numeric: true }));
  if (!entries[0]) throw new Error(`目录中没有可用版本：${parent}`);
  return join(parent, entries[0]);
}

const msvcRoot = latestDirectory(join(visualStudio, 'VC', 'Tools', 'MSVC'));
const msvcBin = join(msvcRoot, 'bin', 'Hostx64', 'x64');
const portableSdk = join(root, '.tooling', 'windows-sdk');
const portableSdkX64 = join(root, '.tooling', 'windows-sdk-x64');
const hasPortableSdk = existsSync(portableSdk) || existsSync(portableSdkX64);
let sdkInclude;
let sdkLibrary;
let sdkBin;
if (hasPortableSdk) {
  if (!existsSync(portableSdk) || !existsSync(portableSdkX64)) throw new Error('项目本地 Windows SDK 不完整。');
  sdkInclude = latestDirectory(join(portableSdk, 'c', 'Include'));
  sdkLibrary = { um: join(portableSdkX64, 'c', 'um', 'x64'), ucrt: join(portableSdkX64, 'c', 'ucrt', 'x64') };
  sdkBin = join(latestDirectory(join(portableSdk, 'c', 'bin')), 'x64');
} else {
  const systemSdk = join(process.env['ProgramFiles(x86)'] ?? 'C:/Program Files (x86)', 'Windows Kits', '10');
  const version = latestDirectory(join(systemSdk, 'Include'));
  sdkInclude = version;
  sdkLibrary = { um: join(systemSdk, 'Lib', basename(version), 'um', 'x64'), ucrt: join(systemSdk, 'Lib', basename(version), 'ucrt', 'x64') };
  sdkBin = join(systemSdk, 'bin', basename(version), 'x64');
}
for (const directory of [sdkLibrary.um, sdkLibrary.ucrt]) {
  if (!existsSync(directory)) throw new Error(`Windows SDK 链接库不存在：${directory}`);
}
const resourceCompiler = join(sdkBin, 'rc.exe');
if (!existsSync(resourceCompiler)) throw new Error(`Windows 资源编译器不存在：${resourceCompiler}`);

const includeDirectories = [
  join(msvcRoot, 'include'),
  join(sdkInclude, 'ucrt'),
  join(sdkInclude, 'um'),
  join(sdkInclude, 'shared'),
  join(sdkInclude, 'winrt'),
  join(sdkInclude, 'cppwinrt'),
];
const libraryDirectories = [sdkLibrary.um, sdkLibrary.ucrt, join(msvcRoot, 'lib', 'x64')];
const tauriArgs = process.argv.slice(2);
if (tauriArgs.length === 0) throw new Error('请提供 dev 或 build 命令。');
const tauriCli = join(root, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');
const child = spawn(process.execPath, [tauriCli, ...tauriArgs], {
  cwd: root,
  stdio: 'inherit',
  shell: false,
  env: {
    ...process.env,
    PATH: [rustBin, msvcBin, sdkBin, process.env.PATH ?? ''].join(delimiter),
    INCLUDE: includeDirectories.join(';'),
    LIB: libraryDirectories.join(';'),
    RC: resourceCompiler,
    RUSTUP_TOOLCHAIN: toolchain,
  },
});
child.on('error', (error) => { throw error; });
child.on('exit', (code) => { process.exitCode = code ?? 1; });
