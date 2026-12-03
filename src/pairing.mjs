import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdir, readFile, realpath, unlink } from 'node:fs/promises';
import { Agent } from 'node:https';
import { isAbsolute, join } from 'node:path';
import { Readable } from 'node:stream';
import { checkServerIdentity } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import nodeFetch from 'node-fetch';
import { isLanIPv4, isWithin, writeJsonFile } from './device-config.mjs';
import { isAccessToken } from './keys.mjs';

const maxPairingLength = 16_384;
const stdioEntry = fileURLToPath(new URL('./paired-stdio.mjs', import.meta.url));
const runFile = promisify(execFile);

export function parsePairing(text) {
  if (text.length > maxPairingLength) throw new Error('接入信息过长。');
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
  const transport = new StreamableHTTPClientTransport(new URL(pairing.url), {
    requestInit: { headers: { Authorization: 'Bearer ' + pairing.token } },
    fetch: (input, init) => connection.fetch(input, {
      ...init,
      signal: init?.signal ? AbortSignal.any([init.signal, controller]) : controller,
    }),
  });
  const client = new Client({ name: 'desktop-reach-pairing', version: '0.1.0' });
  try {
    await client.connect(transport, { signal: controller });
    if (client.getServerVersion()?.name !== 'desktop-reach') throw new Error('服务身份不匹配。');
    await transport.terminateSession();
  } catch (error) {
    if (error.code === 401) throw new Error('访问密钥无效或已撤销，请从设备端取得新的接入信息。');
    throw new Error('无法验证设备连接，请检查设备服务和导出的证书。');
  } finally {
    try { await client.close(); }
    finally { connection.close(); }
  }
}

export async function configureCodex(dataDirectory, codexPath, pairing) {
  if (!codexPath || !isAbsolute(codexPath)) throw new Error('未找到 Codex 应用。');
  await verifyPairing(pairing);
  const url = new URL(pairing.url);
  const name = 'desktopreach_' + url.hostname.replaceAll('.', '_') + '_' + (url.port || '443');

  const directory = join(dataDirectory, 'connections');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const dataRoot = await realpath(dataDirectory);
  const connectionRoot = await realpath(directory);
  if (connectionRoot === dataRoot || !isWithin(dataRoot, connectionRoot)) {
    throw new Error('接入信息必须保存在 DesktopReach 的本机数据目录。');
  }
  const path = join(connectionRoot, name + '.desktopreach');
  const previous = await readFile(path, 'utf8').then(JSON.parse).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  await writeJsonFile(path, pairing, { replace: true });
  try {
    await runFile(codexPath, ['mcp', 'add', name, '--', process.execPath, stdioEntry, path], {
      windowsHide: true, timeout: 10_000,
    });
  } catch {
    if (previous === undefined) await unlink(path);
    else await writeJsonFile(path, previous, { replace: true });
    throw new Error('Codex 配置未能写入，请确认 Codex 已安装并且配置文件可写。');
  }
  return { name, url: pairing.url };
}
