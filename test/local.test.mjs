import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startLocalPrototype } from '../src/local-prototype.mjs';

function createAgent(url, name, key) {
  const client = new Client({ name: `desktopreach-${name}`, version: '0.1.0' });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: `Bearer ${key}` } },
  });
  return { name, client, transport };
}

async function call(agent, name, args) {
  const result = await agent.client.callTool({ name, arguments: args }, undefined, { timeout: 15_000 });
  const text = result.content.filter((item) => item.type === 'text').map((item) => item.text).join('\n');
  assert.ok(!result.isError, `${agent.name} 调用 ${name} 失败：${text}`);
  return text;
}

async function readUntil(agent, pid, marker, initialOutput = '') {
  const deadline = Date.now() + 10_000;
  let output = initialOutput;
  while (!output.includes(marker) && Date.now() < deadline) {
    const response = await call(agent, 'read_process_output', { pid, offset: 0, timeout_ms: 1_000 });
    output += `\n${response}`;
  }
  assert.ok(output.includes(marker), `${agent.name} 的终端未读到 ${marker}：${output}`);
  return output;
}

test('A、B 使用各自密钥同时连接 C，互读文件并分别续读终端输出', { timeout: 90_000 }, async (t) => {
  const prototype = await startLocalPrototype();
  const [a, b] = ['A', 'B'].map((name) => createAgent(prototype.url, name, prototype.keys[name]));
  const invalid = createAgent(prototype.url, '无效密钥', 'invalid-prototype-key');
  t.after(async () => {
    try {
      await Promise.all([a, b, invalid].map(({ client }) => client.close()));
    } finally {
      await prototype.close();
    }
  });

  assert.notEqual(prototype.keys.A, prototype.keys.B);
  await Promise.all([a, b].map(({ client, transport }) => client.connect(transport)));
  assert.ok(a.transport.sessionId && b.transport.sessionId, 'A 和 B 都应收到会话 ID');
  assert.notEqual(a.transport.sessionId, b.transport.sessionId);
  await assert.rejects(invalid.client.connect(invalid.transport), { code: 401 });
  t.diagnostic(`C 的本机地址为 ${prototype.url.href}。A、B 获得不同的会话，无效密钥返回 401。`);

  const filePath = ({ name }) => join(prototype.directory, `${name}.txt`);
  const fileContent = ({ name }) => `${name} 写入的测试内容`;
  await Promise.all([a, b].map((agent) =>
    call(agent, 'write_file', { path: filePath(agent), content: fileContent(agent) }),
  ));
  await Promise.all([[a, b], [b, a]].map(async ([reader, writer]) => {
    const path = filePath(writer);
    assert.equal(await readFile(path, 'utf8'), fileContent(writer));
    const result = await call(reader, 'read_file', { path });
    assert.ok(result.includes(fileContent(writer)), `${reader.name} 未读到 ${writer.name} 的内容`);
  }));
  t.diagnostic('A、B 并发写入各自的文件，双方都通过 MCP 读到了对方写入的内容。');

  const terminals = await Promise.all([a, b].map(async (agent) => {
    const started = await call(agent, 'start_process', {
      command: `node terminal-fixture.mjs ${agent.name}`,
      timeout_ms: 800,
    });
    // DesktopCommanderMCP 在公开的文本响应中提供进程 ID。
    const pid = Number(/^Process started with PID (\d+)\b/m.exec(started)?.[1]);
    assert.ok(Number.isInteger(pid) && pid > 0, `${agent.name} 的终端未返回进程 ID：${started}`);
    const first = `${agent.name}-第一段`;
    const second = `${agent.name}-第二段`;
    const firstOutput = await readUntil(agent, pid, first, started);
    assert.ok(!firstOutput.includes(second), `${agent.name} 的第二段输出应等到放行才出现`);
    return { agent, pid, first, second };
  }));
  assert.notEqual(terminals[0].pid, terminals[1].pid);

  await Promise.all(terminals.map(async ({ agent, pid, first, second }) => {
    await call(agent, 'write_file', { path: join(prototype.directory, `${agent.name}.ready`), content: '继续' });
    const secondOutput = await readUntil(agent, pid, second);
    const other = agent === a ? b : a;
    assert.ok(!secondOutput.includes(`${other.name}-第二段`), `${agent.name} 应只收到自己的终端输出`);
    t.diagnostic(`${agent.name} 在进程 ${pid} 先读到「${first}」，后续 MCP 请求从同一进程读到「${second}」。`);
  }));
});
