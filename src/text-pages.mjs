const textPageBytes = 16 * 1024;
const scanChunkBytes = 64 * 1024;

async function readRange(file, position, length, signal) {
  const buffer = Buffer.allocUnsafe(length);
  let used = 0;
  while (used < length) {
    signal.throwIfAborted();
    const { bytesRead } = await file.read(buffer, used, length - used, position + used);
    if (bytesRead === 0) break;
    used += bytesRead;
  }
  return buffer.subarray(0, used);
}

function textLayout(sample) {
  if (sample[0] === 0xff && sample[1] === 0xfe) {
    return { encoding: 'utf-16le', start: 2, width: 2, unit: (buffer, index) => buffer.readUInt16LE(index) };
  }
  if (sample[0] === 0xfe && sample[1] === 0xff) {
    return { encoding: 'utf-16be', start: 2, width: 2, unit: (buffer, index) => buffer.readUInt16BE(index) };
  }
  try {
    if (sample.includes(0)) return null;
    new TextDecoder('utf-8', { fatal: true }).decode(sample, { stream: true });
  } catch {
    return null;
  }
  const hasBom = sample[0] === 0xef && sample[1] === 0xbb && sample[2] === 0xbf;
  return { encoding: 'utf-8', start: hasBom ? 3 : 0, width: 1, unit: (buffer, index) => buffer[index] };
}

function isLineBreak(before, after) {
  return before === 10 || (before === 13 && after !== 10);
}

async function findFromStart(file, layout, end, offset, signal) {
  if (offset === 0) return layout.start;
  let previous = -1;
  let lines = 0;
  let position = layout.start;
  while (position < end) {
    const block = await readRange(file, position, Math.min(scanChunkBytes, end - position), signal);
    const length = block.length - (block.length % layout.width);
    if (length === 0) return position;
    for (let index = 0; index < length; index += layout.width) {
      const current = layout.unit(block, index);
      if (isLineBreak(previous, current) && ++lines === offset) return position + index;
      previous = current;
    }
    position += length;
  }
  return position;
}

async function findFromEnd(file, layout, end, linesWanted, signal) {
  let after = -1;
  let lines = 0;
  let position = end;
  while (position > layout.start) {
    const start = Math.max(layout.start, position - scanChunkBytes);
    const block = await readRange(file, start, position - start, signal);
    const length = block.length - (block.length % layout.width);
    for (let index = length - layout.width; index >= 0; index -= layout.width) {
      const current = layout.unit(block, index);
      // 文件尾的换行符属于最后一行。
      if (after !== -1 && isLineBreak(current, after) && ++lines === linesWanted) {
        return start + index + layout.width;
      }
      after = current;
    }
    position = start;
  }
  return layout.start;
}

function choosePageEnd(buffer, layout, length) {
  const limit = Math.min(buffer.length, textPageBytes);
  let lastLineEnd = 0;
  let lines = 0;
  for (let index = layout.width; index <= limit; index += layout.width) {
    const before = layout.unit(buffer, index - layout.width);
    const after = index < buffer.length ? layout.unit(buffer, index) : -1;
    if (isLineBreak(before, after)) {
      lastLineEnd = index;
      if (++lines === length) return index;
    }
  }
  if (limit === buffer.length) return limit;
  if (lastLineEnd) return lastLineEnd;

  // 单行超过一页时仍可按字节续读，同时保留完整的字符。
  let end = limit;
  if (layout.width === 1) {
    while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--;
  } else {
    const nextUnit = layout.unit(buffer, end);
    if (nextUnit >= 0xdc00 && nextUnit <= 0xdfff) end -= 2;
  }
  if (end >= layout.width && layout.unit(buffer, end - layout.width) === 13 && layout.unit(buffer, end) === 10) {
    end -= layout.width;
  }
  return end;
}

export async function readTextPage(file, size, { offset, length, byteOffset }, signal) {
  const sample = await readRange(file, 0, Math.min(size, 4096), signal);
  const layout = textLayout(sample);
  if (!layout) return null;
  const end = size - ((size - layout.start) % layout.width);
  let start;
  if (byteOffset !== undefined) {
    start = Math.max(layout.start, Math.min(byteOffset, end));
    if ((start - layout.start) % layout.width !== 0) return { invalidByteOffset: true };
  } else {
    start = offset < 0
      ? await findFromEnd(file, layout, end, -offset, signal)
      : await findFromStart(file, layout, end, offset, signal);
  }
  const data = await readRange(file, start, Math.min(textPageBytes + 4, end - start), signal);
  const buffer = data.subarray(0, data.length - (data.length % layout.width));
  if (byteOffset !== undefined && buffer.length > 0) {
    const first = layout.unit(buffer, 0);
    const partial = layout.width === 1 ? (first & 0xc0) === 0x80 : first >= 0xdc00 && first <= 0xdfff;
    if (partial) return { invalidByteOffset: true };
  }
  const pageEnd = choosePageEnd(buffer, layout, length);
  const text = new TextDecoder(layout.encoding, { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, pageEnd));
  const next = start + pageEnd;
  return {
    text,
    fileSize: size,
    byteOffset: start,
    nextByteOffset: pageEnd > 0 && next < end ? next : null,
  };
}
