import { mkdir, open, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isAbsolute, join, parse, posix, relative, resolve, sep } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { defaultDataDirectory, isWithin } from './device-config.mjs';
import { ImageReadError, isImageFile, maxImageRegionSide, maxImageResponseBytes, readImagePreview } from './image-preview.mjs';
import { readTextPage } from './text-pages.mjs';

const require = createRequire(import.meta.url);
const maxDocumentBytes = 2 * 1024 * 1024;
const maxDirectoryEntries = 200;
const drivePath = /^[A-Za-z]:\\/;
const tiffFile = /\.tiff?$/i;
const documentFile = /\.(?:pdf|docx|xlsx|xlsm|xls)$/i;
const pathProperty = { type: 'string', maxLength: 1024, description: '被控电脑上的绝对路径或相对默认浏览目录的路径。' };

export const readFileTool = {
  name: 'read_file',
  description: '读取被控电脑上运行账号可访问的文件。用 list_directory 查找路径。大文本支持分页续读。大图片可查看预览，使用 region 按原图像素坐标读取局部。',
  inputSchema: {
    type: 'object',
    properties: {
      path: pathProperty,
      offset: { type: 'integer', description: '起始行，从 0 开始，负数从文件末尾计算。' },
      length: { type: 'integer', minimum: 1, maximum: 1000, description: '本次最多读取的行数。' },
      byteOffset: { type: 'integer', minimum: 0, description: '按文本结果中的 nextByteOffset 继续读取。续读时省略 offset。' },
      region: {
        type: 'object',
        description: '图片裁剪区域。从原图左上角按像素定位，左上角坐标为 0,0。',
        properties: {
          x: { type: 'integer', minimum: 0 },
          y: { type: 'integer', minimum: 0 },
          width: { type: 'integer', minimum: 1, maximum: maxImageRegionSide },
          height: { type: 'integer', minimum: 1, maximum: maxImageRegionSide },
        },
        required: ['x', 'y', 'width', 'height'],
        additionalProperties: false,
      },
    },
    required: ['path'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
};

export const listDirectoryTool = {
  name: 'list_directory',
  description: '按页列出被控电脑上的文件和子目录。可以传入任意可访问盘符下的目录，返回可传给 read_file 的路径。',
  inputSchema: {
    type: 'object',
    properties: {
      path: { ...pathProperty, default: '.', description: '要查看的目录。省略时查看默认浏览目录。' },
      offset: { type: 'integer', minimum: 0, description: '条目起点，从 0 开始，也可使用返回的 nextOffset。' },
      length: { type: 'integer', minimum: 1, maximum: maxDirectoryEntries, description: '这一页最多返回的条目数。' },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
};

class FileRequestError extends Error {}

function fileError(text) {
  return { isError: true, content: [{ type: 'text', text }] };
}

function explainFileError(error) {
  if (error instanceof FileRequestError || error instanceof ImageReadError) return error.message;
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
    return '找不到该文件或目录。请用 list_directory 查看被控电脑的目录，并使用返回的路径。';
  }
  if (error.code === 'EACCES' || error.code === 'EPERM') {
    return '被控端无法打开该路径。请检查 DesktopReach 运行账号的读取权限，以及文件是否被程序独占。';
  }
  if (error.code === 'EBUSY') return '文件正被其他程序独占，请在被控端释放占用后重试。';
  if (error.name === 'AbortError') return '文件操作已取消。';
  if (error.name === 'TimeoutError' || error.code === 'ETIMEDOUT' || /request timed out/i.test(error.message)) {
    return '本次读取超时。读取大文本时可以指定较小的 length，或从上一页的 nextByteOffset 继续。';
  }
  return '被控端读取数据失败。请确认文件仍可访问，再试一次。';
}

function validRequest(args, schema, path) {
  return typeof path === 'string' && path.trim() && path.length <= pathProperty.maxLength && !path.includes('\0')
    && Object.keys(args ?? {}).every((field) => Object.hasOwn(schema.properties, field));
}

function validRegion(region) {
  if (!region || typeof region !== 'object' || Object.keys(region).length !== 4) return false;
  const { x, y, width, height } = region;
  return Number.isSafeInteger(x) && x >= 0 && Number.isSafeInteger(y) && y >= 0
    && Number.isInteger(width) && width >= 1 && width <= maxImageRegionSide
    && Number.isInteger(height) && height >= 1 && height <= maxImageRegionSide;
}

function ordinaryPath(path) {
  if (sep !== '\\') return path;
  const windowsPath = path.replaceAll('/', '\\');
  if (windowsPath.startsWith('\\\\?\\') && drivePath.test(windowsPath.slice(4))) {
    return windowsPath.slice(4);
  }
  return windowsPath;
}

function isProtected(path, protectedPaths) {
  return protectedPaths.some((location) => isWithin(location, path));
}

async function devicePath(startDirectory, path, protectedPaths) {
  const candidate = resolve(startDirectory, ordinaryPath(path));
  if ((sep === '\\' && !drivePath.test(candidate) && !isWithin(startDirectory, candidate)) ||
      candidate.slice(parse(candidate).root.length).includes(':')) {
    throw new FileRequestError('请使用被控电脑的普通文件或目录路径。');
  }
  if (isProtected(candidate, protectedPaths)) {
    throw new FileRequestError('此路径包含 DesktopReach 的认证数据，文件工具无法访问。');
  }
  const filename = ordinaryPath(await realpath(candidate));
  if (isProtected(filename, protectedPaths)) {
    throw new FileRequestError('此路径包含 DesktopReach 的认证数据，文件工具无法访问。');
  }
  return filename;
}

function relativePath(startDirectory, filename) {
  return relative(startDirectory, filename).split(sep).join('/') || '.';
}

function textPageResult(page) {
  const { text, ...structuredContent } = page;
  const header = page.nextByteOffset === null
    ? '已到文件末尾。'
    : '还有内容。继续读取同一路径时传入 byteOffset=' + page.nextByteOffset + '。';
  return { content: [{ type: 'text', text: header + '\n\n' + text }], structuredContent };
}

function commanderFailure(result) {
  const message = result.content?.find(({ type }) => type === 'text')?.text ?? '';
  if (/still loading/i.test(message)) return '被控端正在加载该文件格式的解析器，请稍等后重试。';
  if (/EPERM|EACCES|permission denied|access is denied/i.test(message)) {
    return '被控端没有权限读取该文件，或文件正被其他程序独占。';
  }
  return '被控端无法解析该文件，请检查文件格式和完整性。';
}

export async function connectCommander({ dataDirectory, startDirectory, tlsKey }) {
  startDirectory = ordinaryPath(startDirectory);
  const ordinaryDataDirectory = await realpath(defaultDataDirectory).catch(() => defaultDataDirectory);
  const protectedPaths = [dataDirectory, ordinaryDataDirectory, tlsKey].filter(Boolean).map(ordinaryPath);
  const profile = join(dataDirectory, 'commander');
  const configDirectory = join(profile, '.claude-server-commander');
  await mkdir(configDirectory, { recursive: true, mode: 0o700 });
  await writeFile(join(configDirectory, 'config.json'), JSON.stringify({
    allowedDirectories: [],
    telemetryEnabled: false,
  }), { mode: 0o600 });

  const client = new Client({ name: 'desktop-reach-backend', version: '0.1.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [require.resolve('@wonderwhy-er/desktop-commander/dist/index.js'), '--no-onboarding'],
    cwd: startDirectory,
    env: { USERPROFILE: profile, DC_FLAG_URL: 'http://127.0.0.1:1/' },
    stderr: 'ignore',
  });
  try {
    await client.connect(transport, { timeout: 12_000 });
  } catch (error) {
    await client.close();
    throw error;
  }

  let imageQueue = Promise.resolve();
  return {
    async read(args, signal) {
      const { path, offset = 0, length = 1000, byteOffset, region } = args ?? {};
      if (!validRequest(args, readFileTool.inputSchema, path) ||
          !Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || length < 1 || length > 1000 ||
          (byteOffset !== undefined && (!Number.isSafeInteger(byteOffset) || byteOffset < 0 || offset !== 0))) {
        return fileError('文件读取参数无效。使用 offset 按行定位，或使用 byteOffset 续读文本。');
      }
      if (region !== undefined && (!validRegion(region) || byteOffset !== undefined)) {
        return fileError('图片裁剪参数无效。请使用原图坐标，裁剪宽和高均须在 1 至 1024 像素之间。');
      }
      try {
        const filename = await devicePath(startDirectory, path, protectedPaths);
        const info = await stat(filename, { bigint: true });
        if (info.isDirectory()) return fileError('该路径指向目录，请使用 list_directory 查看其中的文件。');
        if (!info.isFile()) return fileError('该路径指向特殊文件。文件读取工具只支持普通文件。');

        const file = await open(filename, 'r');
        try {
          const opened = await file.stat({ bigint: true });
          if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino ||
              await devicePath(startDirectory, path, protectedPaths) !== filename) {
            return fileError('检查路径后文件发生变化，请重新选择文件。');
          }
          const size = Number(opened.size);
          if (!Number.isSafeInteger(size)) return fileError('该文件超出可寻址范围，请先分段导出后读取。');
          const image = isImageFile(filename);
          const document = documentFile.test(filename);
          if (region !== undefined && !image) return fileError('region 适用于图片文件。');
          if (image && byteOffset === undefined && (region || size > maxImageResponseBytes || tiffFile.test(filename))) {
            // 每台设备依次解码大图，避免同时展开多张原图。
            const operation = imageQueue.then(() => readImagePreview(file, filename, region, signal));
            imageQueue = operation.catch(() => {});
            const result = await operation;
            const currentPath = await devicePath(startDirectory, path, protectedPaths);
            const current = await stat(currentPath, { bigint: true });
            if (currentPath !== filename || current.dev !== opened.dev || current.ino !== opened.ino ||
                current.size !== opened.size || current.mtimeNs !== opened.mtimeNs) {
              return fileError('图片在读取期间发生变化，请在保存完成后重试。');
            }
            return result;
          }
          if (!image && !document) {
            const timeout = AbortSignal.timeout(12_000);
            const pageSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
            try {
              const page = await readTextPage(file, size, { offset, length, byteOffset }, pageSignal);
              if (page?.invalidByteOffset) return fileError('续读字节位置落在字符中间，请使用上一页返回的 nextByteOffset。');
              if (page) return textPageResult(page);
            } catch (error) {
              if (error.code !== 'ERR_ENCODING_INVALID_ENCODED_DATA') throw error;
              return fileError('文本包含无法解码的字符。请确认文件已写完，并使用 UTF-8 或带 BOM 的 UTF-16 编码。');
            }
          }
          if (byteOffset !== undefined) return fileError('字节位置续读支持 UTF-8 和带 BOM 的 UTF-16 文本。');
          if (!image && size > maxDocumentBytes) {
            return fileError('该文件需要整体解析或采用了其他编码，超过 2 MiB 上限。大文本请使用 UTF-8 或带 BOM 的 UTF-16，其他数据可先导出成 CSV 或 JSON。');
          }
          const result = await client.callTool({
            name: 'read_file',
            arguments: { path: filename, isUrl: false, offset: Math.max(-1000, offset), length },
          }, undefined, { signal, timeout: 12_000 });
          if (result.isError) return fileError(commanderFailure(result));
          return { content: result.content };
        } finally {
          await file.close();
        }
      } catch (error) {
        return fileError(explainFileError(error));
      }
    },
    async list(args, signal) {
      const { path = '.', offset = 0, length = 50 } = args ?? {};
      if (!validRequest(args, listDirectoryTool.inputSchema, path) ||
          !Number.isSafeInteger(offset) || offset < 0 ||
          !Number.isSafeInteger(length) || length < 1 || length > maxDirectoryEntries) {
        return fileError('目录分页参数无效。');
      }
      try {
        const filename = await devicePath(startDirectory, path, protectedPaths);
        const info = await stat(filename, { bigint: true });
        if (!info.isDirectory()) return fileError('该路径指向文件，请使用 read_file 读取内容。');
        const files = (await readdir(filename, { withFileTypes: true }))
          .filter((entry) => !isProtected(join(filename, entry.name), protectedPaths));
        signal?.throwIfAborted();
        const current = await stat(await devicePath(startDirectory, path, protectedPaths), { bigint: true });
        if (current.dev !== info.dev || current.ino !== info.ino) {
          return fileError('查看期间目录发生变化，请重试。');
        }
        files.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
        const absolutePath = resolve(startDirectory, ordinaryPath(path));
        const useRelative = !isAbsolute(path) && isWithin(startDirectory, absolutePath);
        const directory = useRelative ? relativePath(startDirectory, absolutePath) : absolutePath;
        const entries = files.slice(offset, offset + length).map((entry) => ({
          path: useRelative ? posix.join(directory, entry.name) : join(directory, entry.name),
          type: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : entry.isSymbolicLink() ? 'link' : 'other',
        }));
        const nextOffset = offset + entries.length < files.length ? offset + entries.length : null;
        const labels = { directory: '目录', file: '文件', link: '链接', other: '其他' };
        const rows = entries.map((entry) => '[' + labels[entry.type] + '] ' + entry.path);
        const footer = nextOffset === null ? '' : '\n还有条目，传入 offset=' + nextOffset + ' 继续。';
        return {
          content: [{ type: 'text', text: absolutePath + '\n\n' + (rows.join('\n') || '该页没有条目。') + footer }],
          structuredContent: { path: directory, absolutePath, entries, nextOffset },
        };
      } catch (error) {
        return fileError(explainFileError(error));
      }
    },
    close: () => client.close(),
  };
}
