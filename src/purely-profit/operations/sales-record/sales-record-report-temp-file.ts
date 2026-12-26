// 销售报表 CSV 导出临时文件读写：写临时快照、校验后按块回读，保证有界内存。
import { open, type FileHandle } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';

const READ_BUFFER_BYTES = 64 * 1024;

/** 顺序写入一块文本，返回写入的 UTF-8 字节数 */
export async function writeTempCsvChunk(
  fileHandle: FileHandle,
  chunk: string,
): Promise<number> {
  const buffer = Buffer.from(chunk, 'utf8');
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await fileHandle.write(
      buffer,
      offset,
      buffer.length - offset,
    );
    offset += bytesWritten;
  }
  return buffer.length;
}

export function openTempCsvForRead(filePath: string): Promise<FileHandle> {
  return open(filePath, 'r');
}

/**
 * 按块读取临时文件并解码为 UTF-8 文本；返回读取的原始字节数。
 * 异常（含读盘失败）向上抛出，由调用方中断响应并清理句柄。
 */
export async function readTempCsvText(
  fileHandle: FileHandle,
  onText: (text: string) => Promise<void>,
  shouldAbort: () => boolean,
): Promise<number> {
  const decoder = new StringDecoder('utf8');
  const buffer = Buffer.allocUnsafe(READ_BUFFER_BYTES);
  let totalBytes = 0;
  for (;;) {
    if (shouldAbort()) return totalBytes;
    const { bytesRead } = await fileHandle.read(buffer, 0, buffer.length, null);
    if (bytesRead === 0) break;
    totalBytes += bytesRead;
    if (shouldAbort()) return totalBytes;
    const text = decoder.write(buffer.subarray(0, bytesRead));
    if (text.length > 0) await onText(text);
  }
  if (shouldAbort()) return totalBytes;
  const tail = decoder.end();
  if (tail.length > 0) await onText(tail);
  return totalBytes;
}
