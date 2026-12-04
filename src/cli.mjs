#!/usr/bin/env node
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { defaultDataDirectory, initializeDevice, loadDevice } from './device-config.mjs';
import { openKeyStore } from './keys.mjs';

const help = [
  'DesktopReach Windows 设备服务',
  '初始化：desktop-reach init [--host <IPv4>] [--port <端口>]',
  '访问范围由运行 DesktopReach 的 Windows 账号文件权限决定。',
  '修改配置：desktop-reach configure 使用与 init 相同的参数',
  '局域网：指定本机局域网 IPv4 即可自动生成 HTTPS 证书，也可通过 --tls-cert 和 --tls-key 使用已有证书',
  '密钥：desktop-reach key create <名称> | key list | key revoke <密钥 ID>',
  '接入列表：desktop-reach connections list | connections check',
  '启动：desktop-reach start',
  '各命令可通过 --data-dir <目录> 指定本机设备数据位置。',
].join('\n');

async function main([command, ...args]) {
  if (!command || command === '--help') {
    console.log(help);
    return;
  }
  if (process.platform !== 'win32') throw new Error('当前设备服务支持 Windows');
  const options = { 'data-dir': { type: 'string' } };
  if (command === 'init' || command === 'configure') {
    for (const name of ['workspace', 'host', 'port', 'tls-cert', 'tls-key']) options[name] = { type: 'string' };
  }
  if (command === 'start') {
    options['stop-with-stdin'] = { type: 'boolean' };
    options['show-controllers'] = { type: 'boolean' };
  }
  if (command === 'pair' || command === 'connections') options.codex = { type: 'string' };
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true });
  const dataDirectory = resolve(values['data-dir'] ?? defaultDataDirectory);

  if ((command === 'init' || command === 'configure') && positionals.length === 0) {
    await initializeDevice(dataDirectory, {
      startDirectory: values.workspace,
      host: values.host ?? '127.0.0.1',
      port: values.port === undefined ? 8765 : Number(values.port),
      tlsCert: values['tls-cert'],
      tlsKey: values['tls-key'],
    }, { replace: command === 'configure' });
    console.log('设备配置已保存到 ' + dataDirectory);
    return;
  }

  if (command === 'key') {
    const config = await loadDevice(dataDirectory);
    const keys = openKeyStore(config.dataDirectory);
    const [action, value] = positionals;
    if (action === 'create' && positionals.length === 2) {
      console.log(JSON.stringify(await keys.create(value)));
      return;
    }
    if (action === 'list' && positionals.length === 1) {
      console.log(JSON.stringify(await keys.list(), null, 2));
      return;
    }
    if (action === 'revoke' && positionals.length === 2) {
      await keys.revoke(value);
      console.log('密钥已撤销');
      return;
    }
  }

  if (command === 'pair' && positionals.length === 0) {
    const { configureCodex, readPairingInput } = await import('./pairing.mjs');
    const pairing = await readPairingInput(process.stdin);
    console.log(JSON.stringify(await configureCodex(dataDirectory, values.codex, pairing)));
    return;
  }

  if (command === 'connections') {
    const { listConnections, reconnectDevice, removeConnection } = await import('./pairing.mjs');
    const [action, name] = positionals;
    if ((action === 'list' || action === 'check') && positionals.length === 1) {
      console.log(JSON.stringify(await listConnections(dataDirectory, action === 'check')));
      return;
    }
    if (action === 'reconnect' && positionals.length === 2) {
      console.log(JSON.stringify(await reconnectDevice(dataDirectory, values.codex, name)));
      return;
    }
    if (action === 'remove' && positionals.length === 2) {
      await removeConnection(dataDirectory, values.codex, name);
      return;
    }
  }

  if (command === 'start' && positionals.length === 0) {
    const config = await loadDevice(dataDirectory);
    const { startDeviceServer } = await import('./device-server.mjs');
    const device = await startDeviceServer(config);
    let reportTimer;
    const stop = () => {
      clearInterval(reportTimer);
      device.close().then(
        () => process.exit(0),
        () => process.stderr.write('设备服务未能正常关闭\n', () => process.exit(1)),
      );
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    if (process.connected) process.once('disconnect', stop);
    const ready = { type: 'ready', url: device.url.href, publicCertificate: device.publicCertificate };
    if (values['stop-with-stdin']) {
      process.stdin.once('end', stop);
      process.stdin.once('error', stop);
      process.stdin.resume();
      console.log(JSON.stringify(ready));
    } else {
      console.log('DesktopReach 已启动 ' + device.url.href);
    }
    if (process.connected) process.send(ready);
    if (values['show-controllers']) {
      let previous;
      const report = () => {
        const message = JSON.stringify({ type: 'controllers', controllers: device.listControllers() });
        if (message !== previous) console.log(message);
        previous = message;
      };
      report();
      reportTimer = setInterval(report, 1000).unref();
    }
    return;
  }
  throw new Error('命令或参数无效，请使用 --help 查看用法');
}

main(process.argv.slice(2)).catch((error) => {
  console.error('DesktopReach 启动或命令执行失败：' + error.message);
  process.exitCode = 1;
});
