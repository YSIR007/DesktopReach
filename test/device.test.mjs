import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile as readLocalFile, realpath, rm, writeFile } from 'node:fs/promises';
import { get } from 'node:https';
import { hostname, networkInterfaces, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { crc32, deflateSync } from 'node:zlib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import sharp from 'sharp';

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

function readFile(client, path, range = {}) {
  return client.callTool({ name: 'read_file', arguments: { path, ...range } }, undefined, { timeout: 25_000 });
}

function listDirectory(client, args = {}) {
  return client.callTool({ name: 'list_directory', arguments: args }, undefined, { timeout: 25_000 });
}

async function assertReadable(client, path = 'sample.txt') {
  const result = await readFile(client, path);
  assert.ok(!result.isError, JSON.stringify(result.content));
  assert.match(result.content[0].text, /DesktopReach 设备服务验收-示例/);
}

async function assertImagePreview(result, originalWidth, originalHeight) {
  assert.ok(!result.isError, result.isError ? JSON.stringify(result.content) : undefined);
  const { width, height } = result.structuredContent ?? {};
  assert.deepEqual(
    [result.structuredContent?.originalWidth, result.structuredContent?.originalHeight, result.structuredContent?.isPreview],
    [originalWidth, originalHeight, true],
  );
  assert.ok(width > 0 && height > 0 && Math.max(width, height) <= 2048, '预览的最长边应不超过 2048 像素');
  const image = result.content.find(({ type }) => type === 'image');
  assert.ok(image, '大图预览应通过 MCP 图像内容返回');
  const decoded = await sharp(Buffer.from(image.data, 'base64')).metadata();
  assert.deepEqual([decoded.width, decoded.height], [width, height]);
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
  await writeFile(join(root, 'outside.txt'), '旧路径起点外的测试文件', 'utf8');
  await runCli('init', '--data-dir', dataDirectory, '--workspace', workspace, '--port', '0');
  const settingsPath = join(dataDirectory, 'device.json');
  const { startDirectory, ...settings } = JSON.parse(await readLocalFile(settingsPath, 'utf8'));
  await writeFile(settingsPath, JSON.stringify({ ...settings, workspace: startDirectory }));
  await runCli('configure', '--data-dir', dataDirectory, '--port', '0');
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

  await t.test('既有路径起点内的文件可分页发现', async () => {
    const folder = '记录 数据';
    await mkdir(join(workspace, folder));
    await writeFile(join(workspace, folder, '状态.txt'), '路径起点内的子文件\n', 'utf8');

    const first = await listDirectory(a.client, { length: 1 });
    assert.ok(!first.isError, JSON.stringify(first.content));
    assert.equal(first.structuredContent.entries.length, 1);
    assert.equal(first.structuredContent.nextOffset, 1);

    const second = await listDirectory(a.client, { path: '.', offset: first.structuredContent.nextOffset, length: 1 });
    assert.ok(!second.isError, JSON.stringify(second.content));
    assert.equal(second.structuredContent.nextOffset ?? null, null);
    const rootEntries = [...first.structuredContent.entries, ...second.structuredContent.entries];
    assert.deepEqual(new Map(rootEntries.map(({ path, type }) => [basename(path), type])), new Map([
      ['sample.txt', 'file'],
      [folder, 'directory'],
    ]));

    const nested = await listDirectory(a.client, { path: folder });
    assert.ok(!nested.isError, JSON.stringify(nested.content));
    assert.equal(basename(nested.structuredContent.entries[0].path), '状态.txt');
    assert.match((await readFile(a.client, nested.structuredContent.entries[0].path)).content[0].text, /路径起点内的子文件/);
  });

  await t.test('目录和缺失路径分别提示', async () => {
    const directoryAsFile = await readFile(a.client, '.');
    assert.equal(directoryAsFile.isError, true);
    assert.match(directoryAsFile.content[0].text, /list_directory/);

    const missing = await readFile(a.client, '缺失的文件.txt');
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /找不到|不存在/);
  });

  await t.test('旧配置的相对路径仍可用，运行账号可访问旧起点之外的文件', async () => {
    await assertReadable(a.client);
    for (const path of ['../outside.txt', join(root, 'outside.txt')]) {
      const result = await readFile(a.client, path);
      assert.ok(!result.isError, JSON.stringify(result.content));
      assert.match(result.content[0].text, /旧路径起点外的测试文件/);
    }

    const parent = await listDirectory(a.client, { path: '..' });
    assert.ok(!parent.isError, JSON.stringify(parent.content));
    const entry = parent.structuredContent.entries.find(({ path }) => basename(path) === 'outside.txt');
    assert.equal(entry?.type, 'file');
    const result = await readFile(a.client, entry.path);
    assert.ok(!result.isError, JSON.stringify(result.content));
    assert.match(result.content[0].text, /旧路径起点外的测试文件/);
  });

  await t.test('本机数据目录不能被读取或列出，也不出现在上级目录结果中', async () => {
    const protectedFile = join(dataDirectory, '本机状态.txt');
    await writeFile(protectedFile, '本机状态测试样本', 'utf8');
    assert.equal((await readFile(a.client, protectedFile)).isError, true, '本机数据目录中的文件不能读取');
    assert.equal((await listDirectory(a.client, { path: dataDirectory })).isError, true, '本机数据目录不能浏览');

    const parent = await listDirectory(a.client, { path: root });
    assert.ok(!parent.isError, JSON.stringify(parent.content));
    assert.ok(parent.structuredContent.entries.some(({ path }) => basename(path) === 'outside.txt'));
    assert.ok(!parent.structuredContent.entries.some(({ path }) => basename(path) === basename(dataDirectory)));
  });

  await t.test('大于 2 MiB 的 UTF-8 文本可按行读取中间和末尾', async () => {
    const rows = Array.from({ length: 2400 }, (_, index) => '采样-' + index + ' ' + '测试'.repeat(160));
    const data = rows.join('\r\n') + '\r\n';
    assert.ok(Buffer.byteLength(data) > 2 * 1024 * 1024);
    const name = '大日志.txt';
    await writeFile(join(workspace, name), data, 'utf8');

    const middle = await readFile(a.client, name, { offset: 1234, length: 2 });
    assert.ok(!middle.isError, JSON.stringify(middle.content));
    assert.ok(middle.content[0].text.includes(rows[1234]));
    assert.ok(middle.content[0].text.includes(rows[1235]));
    assert.ok(!middle.content[0].text.includes(rows[1236]));

    const tail = await readFile(a.client, name, { offset: -2, length: 2 });
    assert.ok(!tail.isError, JSON.stringify(tail.content));
    assert.ok(tail.content[0].text.includes(rows.at(-2)));
    assert.ok(tail.content[0].text.includes(rows.at(-1)));
    assert.ok(!tail.content[0].text.includes(rows.at(-3)));
  });

  await t.test('超长单行文本可按字节续读，UTF-8 字符完整', async () => {
    const data = Buffer.from('甲🔧乙'.repeat(230000), 'utf8');
    assert.ok(data.length > 2 * 1024 * 1024);
    const name = '单行数据.json';
    await writeFile(join(workspace, name), data);

    const first = await readFile(a.client, name, { length: 1 });
    assert.ok(!first.isError, JSON.stringify(first.content));
    const firstEnd = first.structuredContent?.nextByteOffset;
    assert.ok(Number.isSafeInteger(firstEnd) && firstEnd > 0 && firstEnd <= 1024 * 1024, '首段应返回有界的续读位置');
    const expectedFirst = data.subarray(0, firstEnd).toString('utf8');
    assert.doesNotMatch(expectedFirst, /\ufffd/u);
    assert.ok(first.content[0].text.includes(expectedFirst), '首段文本应与续读位置对应的原始内容一致');

    const next = await readFile(a.client, name, { byteOffset: firstEnd });
    assert.ok(!next.isError, JSON.stringify(next.content));
    const nextEnd = next.structuredContent?.nextByteOffset;
    assert.ok(Number.isSafeInteger(nextEnd) && nextEnd > firstEnd && nextEnd - firstEnd <= 1024 * 1024);
    const expectedNext = data.subarray(firstEnd, nextEnd).toString('utf8');
    assert.doesNotMatch(expectedNext, /\ufffd/u);
    assert.ok(next.content[0].text.includes(expectedNext), '续读文本应从所报告的字节位置开始');
  });

  const { tools } = await a.client.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), ['list_directory', 'read_file']);

  await t.test('超过 3 MiB 的 PNG 以 MCP 图像内容返回', async () => {
    function pngChunk(type, data) {
      const chunk = Buffer.alloc(data.length + 12);
      chunk.writeUInt32BE(data.length, 0);
      chunk.write(type, 4, 'ascii');
      data.copy(chunk, 8);
      chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
      return chunk;
    }

    const size = 1024;
    const header = Buffer.alloc(13);
    header.writeUInt32BE(size, 0);
    header.writeUInt32BE(size, 4);
    header[8] = 8;
    header[9] = 2;
    const pixels = Buffer.alloc(size * (size * 3 + 1));
    const png = Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      pngChunk('IHDR', header),
      pngChunk('IDAT', deflateSync(pixels, { level: 0 })),
      pngChunk('IEND', Buffer.alloc(0)),
    ]);
    assert.ok(png.length > 3 * 1024 * 1024 && png.length < 5 * 1024 * 1024);
    const name = '采集截图.png';
    await writeFile(join(workspace, name), png);

    const result = await readFile(a.client, name);
    assert.equal(result.isError ?? false, false);
    const image = result.content.find(({ type }) => type === 'image');
    assert.equal(image?.mimeType, 'image/png');
    assert.ok(Buffer.from(image.data, 'base64').equals(png), '返回的图像应与设备上的原文件一致');
  });

  await t.test('约 36 MiB 的 BMP 可预览、无缩放裁取局部并识别越界', async () => {
    const width = 4096;
    const height = 3072;
    const stride = Math.ceil(width * 3 / 4) * 4;
    const bitmap = Buffer.alloc(54 + stride * height);
    bitmap.write('BM');
    bitmap.writeUInt32LE(bitmap.length, 2);
    bitmap.writeUInt32LE(54, 10);
    bitmap.writeUInt32LE(40, 14);
    bitmap.writeInt32LE(width, 18);
    bitmap.writeInt32LE(height, 22);
    bitmap.writeUInt16LE(1, 26);
    bitmap.writeUInt16LE(24, 28);
    bitmap.writeUInt32LE(stride * height, 34);
    const region = { x: 810, y: 647, width: 37, height: 23 };
    const markedPixels = [
      { x: 0, y: 0, rgb: [230, 100, 30] },
      { x: 6, y: 9, rgb: [14, 207, 81] },
      { x: region.width - 1, y: region.height - 1, rgb: [12, 77, 201] },
    ];
    for (const { x, y, rgb: [red, green, blue] } of markedPixels) {
      const offset = 54 + (height - 1 - region.y - y) * stride + (region.x + x) * 3;
      bitmap[offset] = blue;
      bitmap[offset + 1] = green;
      bitmap[offset + 2] = red;
    }
    assert.ok(bitmap.length > 30 * 1024 * 1024 && bitmap.length < 50 * 1024 * 1024);
    const name = '工业采集大图.bmp';
    await writeFile(join(workspace, name), bitmap);

    await assertImagePreview(await readFile(a.client, name), width, height);

    const crop = await readFile(a.client, name, { region });
    assert.ok(!crop.isError, crop.isError ? JSON.stringify(crop.content) : undefined);
    assert.deepEqual(
      [crop.structuredContent.originalWidth, crop.structuredContent.originalHeight, crop.structuredContent.width,
        crop.structuredContent.height, crop.structuredContent.isPreview],
      [width, height, region.width, region.height, false],
    );
    const image = crop.content.find(({ type }) => type === 'image');
    assert.equal(image?.mimeType, 'image/png');
    const { data, info } = await sharp(Buffer.from(image.data, 'base64'))
      .toColourspace('srgb').removeAlpha().raw().toBuffer({ resolveWithObject: true });
    assert.deepEqual([info.width, info.height, info.channels], [region.width, region.height, 3]);
    for (const { x, y, rgb } of markedPixels) {
      const pixel = (y * info.width + x) * info.channels;
      assert.deepEqual([...data.subarray(pixel, pixel + 3)], rgb, '局部图像应保持原图坐标和像素颜色');
    }

    const outOfBounds = await readFile(a.client, name, { region: { x: width - 1, y: height - 2, width: 2, height: 1 } });
    assert.equal(outOfBounds.isError, true);
    assert.match(outOfBounds.content[0].text, /超出|越界/);

    const oversized = await readFile(a.client, name, { region: { x: 0, y: 0, width: 1025, height: 1 } });
    assert.equal(oversized.isError, true);
    assert.match(oversized.content[0].text, /1024|最大/);
  });

  await t.test('超过 15 MiB 的 PNG 可返回小尺寸预览', async () => {
    const width = 3000;
    const height = 2000;
    const channels = 3;
    const png = await sharp(Buffer.alloc(width * height * channels), { raw: { width, height, channels } })
      .png({ compressionLevel: 0 }).toBuffer();
    assert.ok(png.length > 15 * 1024 * 1024 && png.length < 30 * 1024 * 1024);
    const name = '高分辨率采集截图.png';
    await writeFile(join(workspace, name), png);

    await assertImagePreview(await readFile(a.client, name), width, height);
  });

  await t.test('带 BOM 的 UTF-16LE 大文本可完整读取中英文和表情符号尾部', async () => {
    const tail = ['任务采样 English 🔧', '工况结束 Tail 😀'];
    const text = '\ufeff' + '历史记录 Previous\r\n'.repeat(70_000) + tail.join('\r\n') + '\r\n';
    const data = Buffer.from(text, 'utf16le');
    assert.ok(data.length > 2 * 1024 * 1024);
    const name = '设备运行记录.txt';
    await writeFile(join(workspace, name), data);

    const result = await readFile(a.client, name, { offset: -2, length: 2 });
    assert.ok(!result.isError, JSON.stringify(result.content));
    assert.ok(tail.every((line) => result.content[0].text.includes(line)));
    assert.doesNotMatch(result.content[0].text, /历史记录|\ufffd/u);
  });

  await Promise.all([assertReadable(a.client), assertReadable(b.client)]);
  await assert.rejects(connect(device.url, 'invalid-test-key'), { code: 401 });

  const denied = await fetch(device.url, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${keys[1].token}`, 'Mcp-Session-Id': a.transport.sessionId },
  });
  assert.equal(denied.status, 404);
  await denied.text();
  await assertReadable(a.client);
  t.diagnostic('正式服务支持 A、B 并发接入，并拒绝无效密钥、跨会话访问和本机数据目录读取。');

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

test('无需指定路径起点即可启动局域网服务，同一地址重启后仍可使用原证书', { timeout: 90_000 }, async (t) => {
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
  const samplePath = join(workspace, 'sample.txt');
  await writeFile(samplePath, 'DesktopReach 设备服务验收-示例\n', 'utf8');
  await runCli('configure', '--data-dir', dataDirectory, '--host', lanAddress, '--port', '0');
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
      assert.deepEqual((await client.listTools()).tools.map(({ name: toolName }) => toolName).sort(), ['list_directory', 'read_file']);
      await assertReadable(client, samplePath);
      const listedWorkspace = await listDirectory(client, { path: workspace });
      assert.ok(!listedWorkspace.isError, JSON.stringify(listedWorkspace.content));
      const sampleEntry = listedWorkspace.structuredContent.entries.find(({ path }) => basename(path) === 'sample.txt');
      assert.equal(sampleEntry?.type, 'file');
      await assertReadable(client, sampleEntry.path);
      const tiffPath = join(workspace, '裁区样本.tiff');
      const tiff = await sharp({
        create: { width: 16, height: 14, channels: 3, background: { r: 21, g: 93, b: 141 } },
      }).tiff({ compression: 'none' }).toBuffer();
      await writeFile(tiffPath, tiff);
      const region = { x: 3, y: 2, width: 5, height: 4 };
      const tile = await readFile(client, tiffPath, { region });
      assert.ok(!tile.isError, JSON.stringify(tile.content));
      assert.deepEqual(tile.structuredContent.region, region);
      assert.deepEqual([tile.structuredContent.width, tile.structuredContent.height, tile.structuredContent.isPreview], [5, 4, false]);
      const image = tile.content.find(({ type }) => type === 'image');
      assert.equal(image?.mimeType, 'image/png');
      const pixels = await sharp(Buffer.from(image.data, 'base64')).raw().toBuffer();
      assert.deepEqual(Array.from(pixels.subarray(0, 3)), [21, 93, 141]);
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
