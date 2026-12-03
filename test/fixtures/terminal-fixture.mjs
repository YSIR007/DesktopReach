import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const name = process.argv[2];
if (name !== 'A' && name !== 'B') throw new Error('测试进程只接受 A 或 B');

console.log(`${name}-第一段`);
const deadline = Date.now() + 30_000;
while (!existsSync(`${name}.ready`)) {
  if (Date.now() >= deadline) throw new Error('等待后续请求写入放行文件超时');
  await delay(50);
}
console.log(`${name}-第二段`);
