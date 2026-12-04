import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile as readLocalFile, realpath, rm, writeFile } from 'node:fs/promises';
import { get } from 'node:https';
import { hostname, networkInterfaces, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const runFile = promisify(execFile);

async function runCli(...args) {
  const { stdout } = await runFile(process.execPath, [cli, ...args], { windowsHide: true, timeout: 15_000 });
  return stdout.trim();
}

async function launchDevice(dataDirectory) {
  const child = spawn(process.execPath, [cli, 'start', '--stop-with-stdin', '--show-controllers', '--data-dir', dataDirectory], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let diagnostic = '';
  let controllers = [];
  const output = createInterface({ input: child.stdout });
  output.on('line', (line) => {
    const message = JSON.parse(line);
    if (message.type === 'controllers') controllers = message.controllers;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { diagnostic = (diagnostic + chunk).slice(-2000); });
  const exited = once(child, 'exit');
  async function close() {
    if (!child.stdin.destroyed) child.stdin.end();
    const result = await Promise.race([exited, delay(12_000, null, { ref: false })]);
    if (!result && child.exitCode === null && child.signalCode === null) child.kill();
    output.close();
    child.stdin?.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    assert.ok(result?.[0] === 0, `设备服务退出异常 ${JSON.stringify(result)}，退出码 ${child.exitCode}：${diagnostic}`);
  }
  try {
    const ready = await Promise.race([
      once(output, 'line').then(([line]) => JSON.parse(line)),
      exited.then(() => { throw new Error(`设备服务启动失败：${diagnostic}`); }),
      delay(15_000, null, { ref: false }),
    ]);
    assert.equal(ready?.type, 'ready', '设备服务未在限定时间内启动');
    async function waitForControllers(predicate) {
      for (let attempt = 0; attempt < 35; attempt++) {
        if (predicate(controllers)) return controllers;
        await delay(100);
      }
      assert.fail('来访设备列表未及时更新：' + JSON.stringify(controllers));
    }
    return { url: new URL(ready.url), publicCertificate: ready.publicCertificate, close, waitForControllers };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

async function connect(url, token) {
  const client = new Client({ name: 'desktopreach-acceptance', version: '0.1.0' });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  try {
    await client.connect(transport, { timeout: 10_000 });
    return { client, transport };
  } catch (error) {
    await client.close();
    throw error;
  }
}

function readFile(client, path) {
  return client.callTool({ name: 'read_file', arguments: { path } }, undefined, { timeout: 25_000 });
}

async function assertReadable(client) {
  const result = await readFile(client, 'sample.txt');
  assert.ok(!result.isError, JSON.stringify(result.content));
  assert.match(result.content[0].text, /DesktopReach 设备服务验收-示例/);
}

test('正式入口读取授权文件，重启保留密钥，撤销 B 时 A 继续读取', { timeout: 90_000 }, async (t) => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'desktopreach-device-test-'));
  const dataDirectory = join(root, 'data');
  const workspace = join(root, 'workspace');
  const clients = [];
  let device;

  async function closeDevice() {
    try {
      await Promise.all(clients.splice(0).map(({ client }) => client.close()));
    } finally {
      const current = device;
      device = undefined;
      await current?.close();
    }
  }
  t.after(async () => {
    try {
      await closeDevice();
    } finally {
      const resolved = await realpath(root);
      assert.equal(resolved, root);
      assert.equal(dirname(resolved), temp);
      await rm(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });

  await mkdir(workspace);
  await writeFile(join(workspace, 'sample.txt'), 'DesktopReach 设备服务验收-示例\n', 'utf8');
  await writeFile(join(root, 'outside.txt'), '授权目录外的测试文件', 'utf8');
  await runCli('init', '--data-dir', dataDirectory, '--workspace', workspace, '--port', '0');
  const keys = await Promise.all(['A', 'B'].map(async (name) =>
    JSON.parse(await runCli('key', 'create', name, '--data-dir', dataDirectory)),
  ));
  assert.notEqual(keys[0].token, keys[1].token);
  const listed = JSON.parse(await runCli('key', 'list', '--data-dir', dataDirectory));
  assert.deepEqual(listed.map(({ name }) => name).sort(), ['A', 'B']);
  assert.ok(listed.every((entry) => !entry.token && !entry.digest), '密钥列表只展示公开信息');

  async function connectPair() {
    return Promise.all(keys.map(async ({ token }) => {
      const connected = await connect(device.url, token);
      clients.push(connected);
      return connected;
    }));
  }

  device = await launchDevice(dataDirectory);
  const [a, b] = await connectPair();
  assert.equal(a.client.getServerVersion().name, 'desktop-reach');
  assert.ok(a.transport.sessionId && b.transport.sessionId);
  assert.notEqual(a.transport.sessionId, b.transport.sessionId);
  const { tools } = await a.client.listTools();
  assert.deepEqual(tools.map(({ name }) => name), ['read_file']);
  await Promise.all([assertReadable(a.client), assertReadable(b.client)]);
  assert.equal((await readFile(a.client, join(root, 'outside.txt'))).isError, true);
  await assert.rejects(connect(device.url, 'invalid-test-key'), { code: 401 });

  const denied = await fetch(device.url, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${keys[1].token}`, 'Mcp-Session-Id': a.transport.sessionId },
  });
  assert.equal(denied.status, 404);
  await denied.text();
  await assertReadable(a.client);
  t.diagnostic('正式服务支持 A、B 并发接入，并拒绝无效密钥、跨会话访问和授权目录外读取。');

  await closeDevice();
  const nextWorkspace = join(root, 'next workspace');
  await mkdir(nextWorkspace);
  await writeFile(join(nextWorkspace, 'sample.txt'), 'DesktopReach 设备服务验收-示例\n', 'utf8');
  await writeFile(join(nextWorkspace, '已更新.txt'), '设备配置已应用到下一次启动', 'utf8');
  await runCli('configure', '--data-dir', dataDirectory, '--workspace', nextWorkspace, '--port', '0');
  device = await launchDevice(dataDirectory);
  const [restartedA, restartedB] = await connectPair();
  assert.match((await readFile(restartedA.client, '已更新.txt')).content[0].text, /设备配置已应用到下一次启动/);
  await Promise.all([assertReadable(restartedA.client), assertReadable(restartedB.client)]);
  const sessionA = restartedA.transport.sessionId;
  await runCli('key', 'revoke', keys[1].id, '--data-dir', dataDirectory);
  await assert.rejects(readFile(restartedB.client, 'sample.txt'), { code: 401 });
  await assertReadable(restartedA.client);
  assert.equal(restartedA.transport.sessionId, sessionA);
  t.diagnostic('重启后两把密钥仍可用，撤销 B 后 A 保持原会话并成功读取。');
});

test('局域网启动自动生成公开证书，同一地址重启后仍可使用原证书', { timeout: 90_000 }, async (t) => {
  const lanAddress = Object.values(networkInterfaces()).flat().find(({ address, family }) =>
    family === 'IPv4' && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address),
  )?.address;
  if (!lanAddress) return t.skip('当前机器没有可用的私有 IPv4 地址');

  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'desktopreach-lan-test-'));
  const dataDirectory = join(root, 'data');
  const workspace = join(root, 'workspace');
  let device;
  t.after(async () => {
    try {
      await device?.close();
    } finally {
      const resolved = await realpath(root);
      assert.equal(resolved, root);
      assert.equal(dirname(resolved), temp);
      await rm(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });

  await mkdir(workspace);
  await writeFile(join(workspace, 'sample.txt'), 'DesktopReach 设备服务验收-示例\n', 'utf8');
  await runCli('configure', '--data-dir', dataDirectory, '--workspace', workspace, '--host', lanAddress, '--port', '0');
  device = await launchDevice(dataDirectory);
  assert.equal(device.url.protocol, 'https:');
  assert.equal(device.url.hostname, lanAddress);
  assert.ok(device.publicCertificate);
  const certificate = new X509Certificate(Buffer.from(device.publicCertificate, 'base64'));
  assert.equal(certificate.raw.toString('base64'), device.publicCertificate);
  assert.equal(certificate.checkIP(lanAddress), lanAddress);
  assert.equal(certificate.ca, false);

  function requestUnauthenticated(url, ca) {
    return new Promise((resolve, reject) => {
      const request = get(url, { ca }, (response) => {
        response.resume();
        resolve(response.statusCode);
      });
      request.setTimeout(6_000, () => request.destroy(new Error('HTTPS 验证请求超时')));
      request.once('error', reject);
    });
  }

  await assert.rejects(requestUnauthenticated(device.url, []), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
  assert.equal(await requestUnauthenticated(device.url, certificate.toString()), 401);
  await device.close();
  device = undefined;
  device = await launchDevice(dataDirectory);
  assert.equal(device.publicCertificate, certificate.raw.toString('base64'));
  assert.equal(await requestUnauthenticated(device.url, certificate.toString()), 401);

  await t.test('既有接入记录可识别，导入、访问、断开和移除时设备列表正确更新', async () => {
    const { id, token } = JSON.parse(await runCli('key', 'create', '连接端', '--data-dir', dataDirectory));
    const pairing = { version: 1, url: device.url.href, certificate: device.publicCertificate, token };
    const clientDirectory = join(root, '连接端数据');
    const savedDirectory = join(clientDirectory, 'connections');
    const serverName = 'desktopreach_' + lanAddress.replaceAll('.', '_') + '_' + device.url.port;
    await mkdir(savedDirectory, { recursive: true });
    await writeFile(join(savedDirectory, serverName + '.desktopreach'), JSON.stringify(pairing));
    const [legacy] = JSON.parse(await runCli('connections', 'list', '--data-dir', clientDirectory));
    assert.deepEqual([legacy.name, legacy.url, legacy.status], [serverName, device.url.href, 'saved']);
    assert.ok(!legacy.token && !legacy.certificate);

    await writeFile(join(root, 'mcp'), `
      const fs = require('node:fs');
      const [action, name] = process.argv.slice(2);
      const filename = 'codex-registration.json';
      if (action === 'add') fs.writeFileSync(filename, JSON.stringify(process.argv.slice(2)));
      else if (action === 'get' && fs.existsSync(filename)) {
        const [, , , command, ...args] = JSON.parse(fs.readFileSync(filename));
        console.log(JSON.stringify({ name, transport: { type: 'stdio', command, args } }));
      } else if (action === 'remove') fs.unlinkSync(filename);
      else {
        console.error("No MCP server named '" + name + "' found.");
        process.exitCode = 1;
      }
    `);

    function runImport(invitation) {
      const child = runFile(process.execPath, [cli, 'pair', '--data-dir', clientDirectory, '--codex', process.execPath], {
        cwd: root, windowsHide: true, timeout: 18_000,
      });
      child.child.stdin.end(JSON.stringify(invitation));
      return child;
    }

    const result = JSON.parse((await runImport(pairing)).stdout);
    assert.equal(result.url, device.url.href);
    assert.equal(result.deviceName, hostname());
    assert.equal(result.status, 'online');
    assert.ok(Number.isFinite(Date.parse(result.lastSeenAt)));
    const registrationPath = join(root, 'codex-registration.json');
    const registration = await readLocalFile(registrationPath, 'utf8');
    assert.ok(!registration.includes(token), '访问密钥不能写入 Codex 命令参数');
    const [action, name, separator, command, ...args] = JSON.parse(registration);
    assert.deepEqual([action, name, separator], ['add', result.name, '--']);
    const localData = await realpath(clientDirectory);
    assert.equal(args[0], join(localData, 'client', 'DesktopReachConnector.mjs'), 'Codex 应启动用户数据目录中的独立连接器');
    const [online] = JSON.parse(await runCli('connections', 'check', '--data-dir', clientDirectory));
    assert.deepEqual([online.deviceName, online.status], [hostname(), 'online']);
    assert.ok(!online.token && !online.certificate);
    assert.deepEqual(await device.waitForControllers((entries) => entries.length === 0), []);
    const bridge = new StdioClientTransport({ command, args, cwd: root });
    const client = new Client({ name: 'desktopreach-pairing-acceptance', version: '0.1.0' });
    try {
      await client.connect(bridge, { timeout: 12_000 });
      assert.deepEqual((await client.listTools()).tools.map(({ name: toolName }) => toolName), ['read_file']);
      await assertReadable(client);
      const controllers = await device.waitForControllers((entries) => entries.some((entry) => entry.connected));
      assert.equal(controllers.length, 1);
      assert.deepEqual([controllers[0].computerName, controllers[0].address, controllers[0].keyName], [hostname(), lanAddress, '连接端']);
      assert.ok(Number.isFinite(Date.parse(controllers[0].lastActiveAt)));
      assert.ok(!JSON.stringify(controllers).includes(token));
    } finally {
      await client.close();
    }
    await device.waitForControllers((entries) => entries.every((entry) => !entry.connected && !entry.reading));

    const mismatched = new URL(device.url);
    mismatched.hostname = lanAddress === '10.0.0.1' ? '10.0.0.2' : '10.0.0.1';
    await assert.rejects(runImport({ ...pairing, url: mismatched.href }), /公开证书与连接地址不匹配/);
    await assert.rejects(runImport({ ...pairing, token: 'dr_' + '0'.repeat(32) + '.' + 'A'.repeat(43) }), /访问密钥无效或已撤销/);

    async function manageConnection(action) {
      const { stdout } = await runFile(process.execPath, [cli, 'connections', action, name,
        '--data-dir', clientDirectory, '--codex', process.execPath], { cwd: root, windowsHide: true, timeout: 25_000 });
      return stdout.trim();
    }
    const legacyScript = fileURLToPath(new URL('../src/paired-stdio.mjs', import.meta.url));
    await writeFile(registrationPath, JSON.stringify([action, name, separator, command, legacyScript, args[1]]));
    const reconnected = JSON.parse(await manageConnection('reconnect'));
    assert.equal(reconnected.status, 'online');
    assert.deepEqual(JSON.parse(await readLocalFile(registrationPath, 'utf8')), JSON.parse(registration));
    await runCli('key', 'revoke', id, '--data-dir', dataDirectory);
    const [revoked] = JSON.parse(await runCli('connections', 'check', '--data-dir', clientDirectory));
    assert.equal(revoked.status, 'unauthorized');
    assert.equal(revoked.lastSeenAt, reconnected.lastSeenAt);
    await device.close();
    device = undefined;
    const [offline] = JSON.parse(await runCli('connections', 'check', '--data-dir', clientDirectory));
    assert.equal(offline.status, 'unreachable');
    assert.equal(offline.lastSeenAt, revoked.lastSeenAt);

    await writeFile(registrationPath, JSON.stringify([action, name, separator, command, args[0], join(root, 'other.desktopreach')]));
    await assert.rejects(manageConnection('remove'), /同名配置已指向其他接入/);
    await writeFile(registrationPath, registration);
    await manageConnection('remove');
    assert.deepEqual(JSON.parse(await runCli('connections', 'list', '--data-dir', clientDirectory)), []);
    await assert.rejects(readLocalFile(registrationPath), { code: 'ENOENT' });
  });
});
