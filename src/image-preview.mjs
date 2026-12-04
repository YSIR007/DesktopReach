import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

export const maxImageRegionSide = 1024;
export const maxImageResponseBytes = 8 * 1024 * 1024;
const maxPreviewSide = 2048;
const maxImagePixels = 268_402_689;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const runFile = promisify(execFile);

export class ImageReadError extends Error {}

const decodedImage = /\.(?:png|jpe?g|gif|webp|bmp|tiff?)$/i;

export function isImageFile(filename) {
  return decodedImage.test(filename);
}

function imageFormat(header) {
  if (header.subarray(0, 8).equals(pngSignature)) return 'png';
  if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) return 'jpeg';
  const signature = header.toString('ascii', 0, 6);
  if (signature === 'GIF87a' || signature === 'GIF89a') return 'gif';
  if (header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  if (header[0] === 0x42 && header[1] === 0x4d) return 'bmp';
  const tiff = header.subarray(0, 4).toString('hex');
  if (tiff === '49492a00' || tiff === '4d4d002a' || tiff === '49492b00' || tiff === '4d4d002b') return 'tiff';
  throw new ImageReadError('无法识别图片格式，请检查图片是否完整。');
}

function checkImageBounds(width, height, region) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
    throw new ImageReadError('无法获取图片尺寸，请检查图片是否完整。');
  }
  if (width * height > maxImagePixels) {
    throw new ImageReadError('图片像素数超出当前解码能力，请在被控电脑分割后读取。');
  }
  if (region && (region.x > width - region.width || region.y > height - region.height)) {
    throw new ImageReadError('裁剪区域超出原图范围。原图尺寸为 ' + width + ' × ' + height + ' 像素。');
  }
}

function bitmapDimensions(header) {
  if (header.length < 26) throw new ImageReadError('BMP 图片头不完整。');
  const headerSize = header.readUInt32LE(14);
  if (headerSize === 12) return { width: header.readUInt16LE(18), height: header.readUInt16LE(20) };
  if (headerSize < 40) throw new ImageReadError('无法识别此 BMP 图片头。');
  return { width: header.readInt32LE(18), height: Math.abs(header.readInt32LE(22)) };
}

async function renderBitmap(filename, header, region, signal) {
  const { width, height } = bitmapDimensions(header);
  checkImageBounds(width, height, region);
  const script = await readFile(new URL('./windows-bitmap-preview.ps1', import.meta.url), 'utf8');
  const encodedCommand = Buffer.from(script, 'utf16le').toString('base64');
  const program = join(process.env.WINDIR ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const processResult = runFile(program, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodedCommand], {
    windowsHide: true,
    timeout: 20_000,
    maxBuffer: 12 * 1024 * 1024,
    encoding: 'utf8',
    signal,
  });
  processResult.child.stdin.on('error', () => {});
  processResult.child.stdin.end(JSON.stringify({ filename, width, height, region, maxPreviewSide }));
  try {
    const { stdout } = await processResult;
    const result = JSON.parse(stdout);
    return {
      originalWidth: width, originalHeight: height,
      width: result.width, height: result.height, image: Buffer.from(result.data, 'base64'),
    };
  } catch (error) {
    if (signal?.aborted) signal.throwIfAborted();
    if (error.killed) throw new ImageReadError('生成 BMP 预览超时，请稍后重试。');
    throw new ImageReadError('Windows 无法解码此 BMP 图片，请确认文件已保存完整。');
  }
}

async function renderWithSharp(filename, region, signal) {
  let sharp;
  try {
    ({ default: sharp } = await import('sharp'));
  } catch {
    throw new ImageReadError('被控端的图片预览组件不可用，请按项目说明安装依赖。');
  }
  const source = sharp(filename, { limitInputPixels: maxImagePixels, pages: 1, sequentialRead: true });
  try {
    const { width, height } = await source.metadata();
    checkImageBounds(width, height, region);
    signal?.throwIfAborted();
    const pipeline = region
      ? source.extract({ left: region.x, top: region.y, width: region.width, height: region.height }).png()
      : source.resize({ width: maxPreviewSide, height: maxPreviewSide, fit: 'inside', withoutEnlargement: true })
        .flatten({ background: '#ffffff' }).jpeg({ quality: 85 });
    const output = await pipeline.timeout({ seconds: 18 }).toBuffer({ resolveWithObject: true });
    return {
      originalWidth: width, originalHeight: height,
      width: output.info.width, height: output.info.height, image: output.data,
    };
  } catch (error) {
    if (signal?.aborted) signal.throwIfAborted();
    if (error instanceof ImageReadError) throw error;
    if (/pixel limit/i.test(error.message)) throw new ImageReadError('图片像素数超出当前解码能力，请在被控电脑分割后读取。');
    if (/timeout|timed out/i.test(error.message)) throw new ImageReadError('生成图片预览超时，请稍后重试。');
    throw new ImageReadError('被控端无法解码此图片，请检查格式和文件完整性。');
  }
}

export async function readImagePreview(file, filename, region, signal) {
  signal?.throwIfAborted();
  const header = Buffer.alloc(32);
  const { bytesRead } = await file.read(header, 0, header.length, 0);
  const format = imageFormat(header.subarray(0, bytesRead));
  const { image, ...dimensions } = format === 'bmp'
    ? await renderBitmap(filename, header.subarray(0, bytesRead), region, signal)
    : await renderWithSharp(filename, region, signal);
  signal?.throwIfAborted();
  if (image.length === 0 || image.length > maxImageResponseBytes) {
    throw new ImageReadError('图片结果超出单次返回范围，请读取较小的裁剪区域。');
  }
  const original = '原图 ' + dimensions.originalWidth + ' × ' + dimensions.originalHeight + ' 像素。';
  const description = region
    ? original + ' 已读取 ' + dimensions.width + ' × ' + dimensions.height + ' 像素的原尺寸区域。'
    : original + ' 已生成 ' + dimensions.width + ' × ' + dimensions.height
      + ' 像素的预览。查看细节时可传入原图坐标 region，单次区域最多 1024 × 1024 像素。';
  return {
    content: [
      { type: 'text', text: description },
      { type: 'image', mimeType: region ? 'image/png' : 'image/jpeg', data: image.toString('base64') },
    ],
    structuredContent: { ...dimensions, isPreview: !region, ...(region && { region }) },
  };
}
