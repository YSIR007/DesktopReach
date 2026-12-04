import { execFile } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, unlink } from 'node:fs/promises';
import { Agent } from 'node:https';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { checkServerIdentity } from 'node:tls';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import nodeFetch from 'node-fetch';
import { cleanComputerName, computerNameHeader, decodeComputerName, isLanIPv4, isWithin, writeFileAtomically, writeJsonFile } from './device-config.mjs';
import { isAccessToken } from './keys.mjs';

const maxPairingLength = 16_384;
const connectionNamePattern = /^desktopreach_((?:\d{1,3}_){3}\d{1,3})_(\d{1,5})$/;
const connectorFilename = 'DesktopReachConnector.mjs';
const runFile = promisify(execFile);
const codexOptions = { windowsHide: true, timeout: 10_000 };

export function parsePairing(text, { saved = false } = {}) {
  if (text.length > maxPairingLength + (saved ? 1024 : 0)) throw new Error('接入信息过长。');
  let value;
  let url;
  try {
    value = JSON.parse(text);
    url = new URL(value.url);
  } catch {
    throw new Error('接入信息格式无效，请从设备端重新复制。');
  }
  if (value.version !== 1 || !isAccessToken(value.token)) throw new Error('接入信息版本或访问密钥无效。');
  if (url.protocol !== 'https:' || !isLanIPv4(url.hostname) || url.port === '0' || url.pathname !== '/mcp' ||
      url.username || url.password || url.search || url.hash) throw new Error('接入地址必须为局域网 HTTPS MCP 地址。');

  let certificate;
  try {
    if (typeof value.certificate !== 'string') throw new Error();
    certificate = new X509Certificate(Buffer.from(value.certificate, 'base64'));
  } catch {
    throw new Error('接入信息中的公开证书无效。');
  }
  if (!certificate.checkIP(url.hostname)) throw new Error('公开证书与连接地址不匹配。');
  const now = Date.now();
  if (now < certificate.validFromDate.getTime() || now >= certificate.validToDate.getTime()) {
    throw new Error('公开证书当前无效，请在设备端重新导出接入信息。');
  }
  return { version: 1, url: url.href, certificate: certificate.raw.toString('base64'), token: value.token };
}

export async function readPairingInput(input) {
  let text = '';
  input.setEncoding('utf8');
  for await (const chunk of input) {
    text += chunk;
    if (text.length > maxPairingLength) throw new Error('接入信息过长。');
  }
  return parsePairing(text);
}

export function openPairedTransport(pairing) {
  const certificate = new X509Certificate(Buffer.from(pairing.certificate, 'base64'));
  const agent = new Agent({
    ca: certificate.toString(),
    minVersion: 'TLSv1.2',
    rejectUnauthorized: true,
    checkServerIdentity(host, peer) {
      return checkServerIdentity(host, peer) ?? (peer.raw?.equals(certificate.raw)
        ? undefined
        : new Error('设备实际证书与导入的证书不匹配。'));
    },
  });
  const fetch = async (input, init) => {
    if (new URL(input).href !== pairing.url) throw new Error('已拒绝访问接入地址以外的目标。');
    const response = await nodeFetch(input, { ...init, agent, redirect: 'error', compress: false });
    const noBody = response.status === 204 || response.status === 205 || response.status === 304 || init?.method === 'HEAD';
    if (noBody) response.body?.resume();
    return new Response(noBody || !response.body ? null : Readable.toWeb(response.body), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
  return { fetch, close: () => agent.destroy() };
}

async function verifyPairing(pairing) {
  const connection = openPairedTransport(pairing);
  const controller = AbortSignal.timeout(8_000);
  const headers = { Authorization: 'Bearer ' + pairing.token };
  const fetch = (input, init) => connection.fetch(input, {
    ...init,
    signal: init?.signal ? AbortSignal.any([init.signal, controller]) : controller,
  });
  let client;
  try {
    const response = await fetch(pairing.url, { method: 'HEAD', headers });
    if (response.status === 204 && response.headers.has(computerNameHeader)) {
      return decodeComputerName(response.headers.get(computerNameHeader));
    }
    if (response.status === 401) throw Object.assign(new Error(), { code: 401 });
    if (![400, 404, 405, 501].includes(response.status)) throw new Error();

    // 旧版设备尚未提供状态查询，仍可通过 MCP 握手验证。
    const transport = new StreamableHTTPClientTransport(new URL(pairing.url), { requestInit: { headers }, fetch });
    client = new Client({ name: 'desktop-reach-pairing', version: '0.1.0' });
    await client.connect(transport, { signal: controller });
    const server = client.getServerVersion();
    if (server?.name !== 'desktop-reach') throw new Error();
    await transport.terminateSession();
    return cleanComputerName(server.title);
  } catch (error) {
    if (error.code === 401) {
      throw Object.assign(new Error('访问密钥无效或已撤销，请从设备端取得新的接入信息。'), { code: 401 });
    }
    throw new Error('无法验证设备连接，请检查设备服务和导出的证书。');
  } finally {
    try { await client?.close(); }
    finally { connection.close(); }
  }
}

async function openLocalDirectory(dataDirectory, name, create = false) {
  const directory = join(dataDirectory, name);
  if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
  const dataRoot = await realpath(dataDirectory);
  const resolved = await realpath(directory);
  if (resolved === dataRoot || !isWithin(dataRoot, resolved)) {
    throw new Error('接入信息和连接器必须保存在 DesktopReach 的本机数据目录。');
  }
  return resolved;
}

async function installConnector(dataDirectory) {
  const bundle = await readFile(new URL('../dist/' + connectorFilename, import.meta.url)).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    throw new Error('找不到独立连接器，请更新完整的 DesktopReach 构建文件。');
  });
  const directory = await openLocalDirectory(dataDirectory, 'client', true);
  const path = join(directory, connectorFilename);
  await writeFileAtomically(path, bundle, { replace: true });
  return path;
}

async function isManagedConnector(dataDirectory, path) {
  if (typeof path !== 'string' || !isAbsolute(path)) return false;
  if (basename(path) === 'paired-stdio.mjs') return true;
  if (basename(path) !== connectorFilename) return false;
  const directory = await openLocalDirectory(dataDirectory, 'client').catch(async (error) => {
    if (error.code !== 'ENOENT') throw error;
    return join(await realpath(dataDirectory), 'client');
  });
  return resolve(path) === join(directory, connectorFilename);
}

function getSavedUrl(name) {
  const match = connectionNamePattern.exec(name);
  if (!match) return;
  const address = match[1].replaceAll('_', '.');
  const port = Number(match[2]);
  if (isLanIPv4(address) && port > 0 && port <= 65535) return new URL('https://' + address + ':' + port + '/mcp').href;
}

async function loadConnection(directory, name) {
  const url = getSavedUrl(name);
  if (!url) throw new Error('接入记录名称无效。');
  const path = join(directory, name + '.desktopreach');
  const info = await lstat(path);
  if (!info.isFile()) throw new Error('接入记录必须为普通文件。');
  const text = info.size <= maxPairingLength * 4 ? await readFile(path, 'utf8') : '';
  let record;
  try { record = JSON.parse(text); } catch { }
  const statusPath = join(directory, name + '.status.json');
  const recordHash = createHash('sha256').update(text).digest('hex');
  const cached = await readFile(statusPath, 'utf8').then(JSON.parse).catch(() => null);
  const known = cached?.recordHash === recordHash ? cached : record;
  const valid = record?.version === 1 && record.url === url && isAccessToken(record.token) && typeof record.certificate === 'string';
  const lastSeenAt = typeof known?.lastSeenAt === 'string' && Number.isFinite(Date.parse(known.lastSeenAt))
    ? known.lastSeenAt : info.mtime.toISOString();
  return {
    path, text, statusPath, recordHash,
    summary: {
      name, url, deviceName: cleanComputerName(known?.deviceName),
      lastSeenAt: valid ? lastSeenAt : null,
      status: valid ? 'saved' : 'invalid',
    },
  };
}

async function checkConnection(connection) {
  const { summary } = connection;
  if (summary.status === 'invalid') return summary;
  let pairing;
  try { pairing = parsePairing(connection.text, { saved: true }); }
  catch (error) { return { ...summary, status: 'invalid', detail: error.message }; }

  let deviceName;
  try { deviceName = await verifyPairing(pairing); }
  catch (error) {
    return { ...summary, status: error.code === 401 ? 'unauthorized' : 'unreachable', detail: error.message };
  }
  deviceName ||= summary.deviceName;
  const lastSeenAt = new Date().toISOString();
  // 状态文件与接入记录内容绑定，检测结果不会覆盖更新后的凭据。
  await writeJsonFile(connection.statusPath, { recordHash: connection.recordHash, deviceName, lastSeenAt }, { replace: true })
    .catch(() => {});
  return { ...summary, deviceName, lastSeenAt, status: 'online' };
}

export async function listConnections(dataDirectory, check = false) {
  let directory;
  try { directory = await openLocalDirectory(dataDirectory, 'connections'); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const names = (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith('.desktopreach'))
    .map((entry) => entry.name.slice(0, -'.desktopreach'.length))
    .filter(getSavedUrl);
  const entries = [];
  for (let offset = 0; offset < names.length; offset += 8) {
    const batch = await Promise.all(names.slice(offset, offset + 8).map(async (name) => {
      try {
        const connection = await loadConnection(directory, name);
        return check ? await checkConnection(connection) : connection.summary;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }));
    entries.push(...batch.filter(Boolean));
  }
  return entries;
}

export async function configureCodex(dataDirectory, codexPath, pairing) {
  if (!codexPath || !isAbsolute(codexPath)) throw new Error('未找到 Codex 应用。');
  const deviceName = await verifyPairing(pairing);
  const lastSeenAt = new Date().toISOString();
  const url = new URL(pairing.url);
  const name = 'desktopreach_' + url.hostname.replaceAll('.', '_') + '_' + (url.port || '443');
  const connector = await installConnector(dataDirectory);
  const connectionRoot = await openLocalDirectory(dataDirectory, 'connections', true);
  const path = join(connectionRoot, name + '.desktopreach');
  const previous = await readFile(path, 'utf8').then(JSON.parse).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  await writeJsonFile(path, { ...pairing, deviceName, lastSeenAt }, { replace: true });
  try {
    await runFile(codexPath, ['mcp', 'add', name, '--', process.execPath, connector, path], codexOptions);
  } catch {
    if (previous === undefined) await unlink(path);
    else await writeJsonFile(path, previous, { replace: true });
    throw new Error('Codex 配置未能写入，请确认 Codex 已安装并且配置文件可写。');
  }
  return { name, url: pairing.url, deviceName, lastSeenAt, status: 'online' };
}

export async function reconnectDevice(dataDirectory, codexPath, name) {
  const directory = await openLocalDirectory(dataDirectory, 'connections');
  const connection = await loadConnection(directory, name);
  if (connection.summary.status === 'invalid') throw new Error('接入记录无效，请重新导入接入信息。');
  return configureCodex(dataDirectory, codexPath, parsePairing(connection.text, { saved: true }));
}

export async function removeConnection(dataDirectory, codexPath, name) {
  if (!codexPath || !isAbsolute(codexPath)) throw new Error('未找到 Codex 应用。');
  const directory = await openLocalDirectory(dataDirectory, 'connections');
  const { path, statusPath } = await loadConnection(directory, name);
  let configuration;
  try {
    const { stdout } = await runFile(codexPath, ['mcp', 'get', name, '--json'], codexOptions);
    configuration = JSON.parse(stdout);
  } catch (error) {
    if (error.code !== 1 || !error.stderr?.includes("No MCP server named '" + name + "' found.")) {
      throw new Error('无法读取 Codex 配置，请确认 Codex 已安装并且配置文件可读。');
    }
  }
  if (configuration) {
    const args = configuration.transport?.args;
    if (configuration.transport?.type !== 'stdio' || args?.length !== 2 ||
        typeof args[1] !== 'string' || resolve(args[1]) !== path || !await isManagedConnector(dataDirectory, args[0])) {
      throw new Error('Codex 中的同名配置已指向其他接入，请在 Codex 中检查。');
    }
    try { await runFile(codexPath, ['mcp', 'remove', name], codexOptions); }
    catch { throw new Error('无法移除 Codex 配置，请确认配置文件可写。'); }
  }
  await unlink(path);
  await unlink(statusPath).catch(() => {});
}
