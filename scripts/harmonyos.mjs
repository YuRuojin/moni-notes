import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const projectPath = fileURLToPath(new URL('../apps/harmonyos/', import.meta.url));
const args = process.argv.slice(2);

if (process.platform === 'win32' && (args[0] === 'build' || args[0] === 'run')) {
  const argumentList = args.map((argument) => {
    const value = argument.includes(' ') ? `"${argument}"` : argument;
    return `'${value.replaceAll("'", "''")}'`;
  }).join(',');
  const command = `$process = Start-Process -FilePath 'devecocli.cmd' -ArgumentList @(${argumentList}) -WorkingDirectory '${projectPath.replaceAll("'", "''")}' -NoNewWindow -PassThru -Wait; exit $process.ExitCode`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-Command', command], { stdio: 'inherit' });
  if (result.error) {
    throw result.error;
  }
  process.exit(result.status ?? 1);
} else {
  const result = spawnSync('devecocli', args, { cwd: projectPath, stdio: 'inherit' });
  if (result.error) {
    throw result.error;
  }
  process.exit(result.status ?? 1);
}
