import { readFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { streamableHttpToStdio } from 'supergateway/dist/gateways/streamableHttpToStdio.js';
import { cleanComputerName, computerNameHeader } from './device-config.mjs';
import { openPairedTransport, parsePairing } from './pairing.mjs';

try {
  const pairing = parsePairing(await readFile(process.argv[2], 'utf8'), { saved: true });
  // 此进程只服务这一条 MCP 接入。让 Supergateway 使用指定地址和证书的 HTTPS 连接。
  globalThis.fetch = openPairedTransport(pairing).fetch;
  await streamableHttpToStdio({
    streamableHttpUrl: pairing.url,
    headers: {
      Authorization: 'Bearer ' + pairing.token,
      [computerNameHeader]: encodeURIComponent(cleanComputerName(hostname())),
    },
    logger: {
      info() {},
      error() { console.error('DesktopReach 与设备的 MCP 连接异常。'); },
    },
  });
} catch {
  console.error('DesktopReach 无法打开接入信息，请在桌面应用中重新导入。');
  process.exitCode = 1;
}
