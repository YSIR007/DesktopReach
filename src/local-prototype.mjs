import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const require = createRequire(import.meta.url);
const host = '127.0.0.1';
const runFile = promisify(execFile);

async function pickPort() {
  const probe = createServer();
  probe.listen(0, host);
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function waitForGateway(healthUrl, gateway) {
  const deadline = Date.now() + 12_000;
  let lastError;
  while (gateway.pid && gateway.exitCode === null && Date.now() < deadline) {
    try {
      const response = await fetch(healthUrl, { signal: AbortSignal.timeout(500) });
      if (response.ok && (await response.text()) === 'ok') return;
      lastError = new Error(`健康端点返回 HTTP ${response.status}`);
    } catch (error) {
      lastError = error.cause ?? error;
    }
    await delay(100);
  }
  const detail = lastError ? `：${lastError.message}` : '';
  throw new Error(`Supergateway 未通过本机健康检查${detail}`, { cause: lastError });
}

async function stopGateway(gateway, gatewayClosed) {
  gateway.stdin.end();
  const stopped = await Promise.race([gatewayClosed.then(() => true), delay(12_000, false, { ref: false })]);
  if (stopped) return;
  if (gateway.pid && gateway.exitCode === null && gateway.signalCode === null) {
    await runFile('taskkill.exe', ['/PID', String(gateway.pid), '/T', '/F'], { windowsHide: true, timeout: 5_000 });
  }
  throw new Error('Supergateway 正常退出超时');
}

export async function startLocalPrototype() {
  if (process.platform !== 'win32') throw new Error('此原型用于 Windows 本机联调');

  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'desktopreach-prototype-'));
  const directory = join(root, 'files');
  const profile = join(root, 'profile');
  const commanderConfig = join(profile, '.claude-server-commander');
  const gatewayConfig = join(root, 'gateway.json');
  const keys = { A: randomBytes(24).toString('base64url'), B: randomBytes(24).toString('base64url') };
  let gateway;
  let gatewayClosed;
  let recentOutput = '';
  const log = (chunk) => { recentOutput = (recentOutput + chunk).slice(-4_000); };

  async function close() {
    try {
      if (gateway) await stopGateway(gateway, gatewayClosed);
    } finally {
      const resolved = await realpath(root);
      if (resolved !== root || dirname(resolved) !== temp) throw new Error('临时目录已变更，停止清理');
      await rm(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  }

  try {
    await mkdir(directory);
    await mkdir(commanderConfig, { recursive: true });
    await copyFile(new URL('../test/fixtures/terminal-fixture.mjs', import.meta.url), join(directory, 'terminal-fixture.mjs'));
    await writeFile(join(commanderConfig, 'config.json'), JSON.stringify({
      allowedDirectories: [directory],
      defaultShell: 'cmd.exe',
      telemetryEnabled: false,
    }));

    const port = await pickPort();
    const origin = `http://${host}:${port}`;
    const healthUrl = new URL('/healthz', origin);
    await writeFile(gatewayConfig, JSON.stringify({
      host,
      port,
      healthEndpoint: '/healthz',
      mcpServers: {
        c: {
          path: '/',
          command: process.execPath,
          args: [require.resolve('@wonderwhy-er/desktop-commander/dist/index.js'), '--no-onboarding'],
          cwd: directory,
          env: { USERPROFILE: profile, DC_FLAG_URL: new URL('/feature-flags', origin).href },
          outputTransport: 'streamableHttp',
          stateful: true,
          apiKey: Object.values(keys),
          tools: ['read_file', 'write_file', 'start_process', 'read_process_output'],
        },
      },
    }));

    const env = Object.fromEntries(Object.entries(process.env).filter(
      ([name]) => !/^SUPERGATEWAY_API_KEY(?:_FILE)?$/i.test(name),
    ));
    gateway = spawn(process.execPath, [require.resolve('supergateway/dist/index.js'), '--config', gatewayConfig], {
      cwd: directory,
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    gatewayClosed = new Promise((resolve) => gateway.once('close', resolve));
    gateway.stdout.on('data', log);
    gateway.stderr.on('data', log);
    gateway.on('error', log);
    gateway.stdin.on('error', log);
    await waitForGateway(healthUrl, gateway);
    return { directory, keys, url: new URL('/mcp', origin), close };
  } catch (error) {
    await close();
    throw new Error(`原型启动失败：${error.message}\n${recentOutput.trim()}`, { cause: error });
  }
}
