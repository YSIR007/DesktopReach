import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktop = fileURLToPath(new URL('./', import.meta.url));
const output = fileURLToPath(new URL('../dist/', import.meta.url));
const compiler = ['Framework64', 'Framework']
  .map((framework) => join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', framework, 'v4.0.30319', 'csc.exe'))
  .find(existsSync);

if (process.platform !== 'win32' || !compiler) throw new Error('构建托盘应用需要 Windows 和 .NET Framework 编译器');

await import('./build-connector.mjs');
mkdirSync(output, { recursive: true });
const executable = join(output, 'DesktopReach.exe');
const sources = readdirSync(desktop).filter((filename) => filename.endsWith('.cs')).map((filename) => join(desktop, filename));
execFileSync(compiler, [
  '/nologo', '/target:winexe', '/optimize+', '/codepage:65001', '/utf8output', '/out:' + executable,
  '/win32icon:' + join(desktop, 'desktopreach.ico'),
  '/win32manifest:' + join(desktop, 'DesktopReach.manifest'),
  '/reference:System.Drawing.dll', '/reference:System.Windows.Forms.dll', '/reference:System.Web.Extensions.dll',
  ...sources,
], { stdio: 'inherit', windowsHide: true });
console.log('托盘应用已生成 ' + executable);
