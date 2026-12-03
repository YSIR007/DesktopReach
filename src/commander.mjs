import { mkdir, realpath, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { isWithin } from './device-config.mjs';

const require = createRequire(import.meta.url);
const maxFileBytes = 2 * 1024 * 1024;

export const readFileTool = {
  name: 'read_file',
  description: '读取授权工作目录中的本地文件，支持按行分页。',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', maxLength: 1024, description: '工作目录下的文件路径' },
      offset: { type: 'integer', description: '起始行，负数从文件末尾计算' },
      length: { type: 'integer', minimum: 1, maximum: 1000, description: '读取行数' },
    },
    required: ['path'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
};

function readError(text) {
  return { isError: true, content: [{ type: 'text', text }] };
}

export async function connectCommander({ dataDirectory, workspace }) {
  const profile = join(dataDirectory, 'commander');
  const configDirectory = join(profile, '.claude-server-commander');
  await mkdir(configDirectory, { recursive: true, mode: 0o700 });
  await writeFile(join(configDirectory, 'config.json'), JSON.stringify({
    allowedDirectories: [workspace],
    telemetryEnabled: false,
  }), { mode: 0o600 });

  const client = new Client({ name: 'desktop-reach-backend', version: '0.1.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [require.resolve('@wonderwhy-er/desktop-commander/dist/index.js'), '--no-onboarding'],
    cwd: workspace,
    env: { USERPROFILE: profile, DC_FLAG_URL: 'http://127.0.0.1:1/' },
    stderr: 'ignore',
  });
  try {
    await client.connect(transport, { timeout: 12_000 });
  } catch (error) {
    await client.close();
    throw error;
  }

  return {
    async read(args, signal) {
      const { path, offset = 0, length = 1000 } = args ?? {};
      if (typeof path !== 'string' || !path.trim() || path.length > 1024 || path.includes('\0')
        || !Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || length < 1 || length > 1000
        || Object.keys(args).some((field) => !Object.hasOwn(readFileTool.inputSchema.properties, field))) {
        return readError('文件读取参数无效');
      }
      try {
        const candidate = resolve(workspace, path);
        if (!isWithin(workspace, candidate) || relative(workspace, candidate).includes(':')) {
          return readError('文件在授权工作目录之外');
        }
        const filename = await realpath(candidate);
        if (!isWithin(workspace, filename)) return readError('文件在授权工作目录之外');
        const info = await stat(filename);
        if (!info.isFile() || info.size > maxFileBytes) {
          return readError('只支持读取不超过 2 MiB 的普通文件');
        }
        const result = await client.callTool({
          name: 'read_file',
          arguments: { path: filename, isUrl: false, offset, length },
        }, undefined, { signal, timeout: 12_000 });
        if (result.isError) return readError('读取文件失败');
        return { content: result.content };
      } catch {
        return readError('读取文件失败，请检查文件路径及权限');
      }
    },
    close: () => client.close(),
  };
}
