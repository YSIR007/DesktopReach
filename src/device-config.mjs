import { randomUUID } from 'node:crypto';
import { link, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export const defaultDataDirectory = join(process.env.LOCALAPPDATA ?? homedir(), 'DesktopReach');
export const computerNameHeader = 'x-desktopreach-computer';

export function cleanComputerName(value) {
  return typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 64).toWellFormed() : '';
}

export function decodeComputerName(value) {
  if (typeof value !== 'string' || value.length > 768) return '';
  try { return cleanComputerName(decodeURIComponent(value)); }
  catch { return ''; }
}

export function isWithin(directory, target) {
  const route = relative(directory, target);
  return !isAbsolute(route) && route !== '..' && !route.startsWith('..' + sep);
}

export async function writeJsonFile(path, value, { replace = false } = {}) {
  return writeFileAtomically(path, JSON.stringify(value, null, 2), { replace });
}

export async function writeFileAtomically(path, contents, { replace = false } = {}) {
  const pending = path + '.' + randomUUID() + '.tmp';
  await writeFile(pending, contents, { flag: 'wx', mode: 0o600 });
  try {
    await (replace ? rename : link)(pending, path);
  } finally {
    try {
      await unlink(pending);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

export function isLanIPv4(host) {
  if (!isIPv4(host)) return false;
  const [first, second] = host.split('.').map(Number);
  return first === 10
    || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && second === 168);
}

async function validateConfig(config) {
  const { host, port, tlsCert, tlsKey } = config;
  if (host !== '127.0.0.1' && !isLanIPv4(host)) throw new Error('监听地址必须是本机回环或局域网 IPv4 地址');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('端口必须在 0 到 65535 之间');
  if (Boolean(tlsCert) !== Boolean(tlsKey)) {
    throw new Error('自备 HTTPS 证书须同时提供证书和私钥');
  }
  const settings = { host, port };
  const startDirectory = config.startDirectory ?? config.workspace;
  if (typeof startDirectory === 'string' && startDirectory.trim()) {
    settings.startDirectory = resolve(startDirectory);
  }
  if (!tlsCert) return settings;

  const cert = await realpath(resolve(tlsCert));
  const key = await realpath(resolve(tlsKey));
  return { ...settings, tlsCert: cert, tlsKey: key };
}

async function availableStartDirectory(configured) {
  for (const candidate of [configured, homedir(), process.cwd()].filter(Boolean)) {
    try {
      const directory = await realpath(candidate);
      if ((await stat(directory)).isDirectory()) return directory;
    } catch {
      // 原配置的目录不可用时，从当前账号的用户目录起步。
    }
  }
  throw new Error('未找到可用的默认浏览目录。');
}

export async function initializeDevice(directory, options, { replace = false } = {}) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const dataDirectory = await realpath(directory);
  const configPath = join(dataDirectory, 'device.json');
  const requestedDirectory = options.startDirectory ?? options.workspace;
  let previous;
  if (replace && requestedDirectory === undefined) {
    previous = await readFile(configPath, 'utf8').then(JSON.parse).catch((error) => {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    });
  }
  const config = await validateConfig({
    ...options, startDirectory: requestedDirectory ?? previous?.startDirectory ?? previous?.workspace,
  });
  await mkdir(join(dataDirectory, 'keys'), { recursive: true, mode: 0o700 });
  try {
    await writeJsonFile(configPath, config, { replace });
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('该数据目录已有设备配置');
    throw error;
  }
  return config;
}

export async function loadDevice(directory) {
  const dataDirectory = await realpath(directory);
  let config;
  try {
    config = JSON.parse(await readFile(join(dataDirectory, 'device.json'), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('请先用 init 初始化设备');
    throw error;
  }
  const settings = await validateConfig(config);
  const startDirectory = await availableStartDirectory(settings.startDirectory);
  return { dataDirectory, ...settings, startDirectory };
}
