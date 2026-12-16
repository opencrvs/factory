import { inflateRawSync } from 'node:zlib';

/** The largest file that the reader unpacks. A retries.json file is a few kilobytes. */
const MAX_ENTRY_BYTES = 20 * 1024 * 1024;

const END_OF_DIRECTORY = 0x06054b50;
const DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_HEADER = 0x04034b50;

/**
 * Reads the files in a zip archive, such as a GitHub Actions artifact. It
 * reads only what GitHub writes: files that are stored or compressed with
 * deflate, and no zip64. Node has no zip reader, and the factory needs only
 * this, so it does not add a package.
 */
export function readZip(archive: Uint8Array): Map<string, Buffer> {
  const data = Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength);
  const end = findEndOfDirectory(data);
  const count = data.readUInt16LE(end + 10);
  let offset = data.readUInt32LE(end + 16);
  const files = new Map<string, Buffer>();

  for (let index = 0; index < count; index++) {
    if (data.readUInt32LE(offset) !== DIRECTORY_ENTRY) throw new Error('The zip archive has a damaged central directory.');
    const method = data.readUInt16LE(offset + 10);
    const compressedSize = data.readUInt32LE(offset + 20);
    const size = data.readUInt32LE(offset + 24);
    const nameLength = data.readUInt16LE(offset + 28);
    const extraLength = data.readUInt16LE(offset + 30);
    const commentLength = data.readUInt16LE(offset + 32);
    const localOffset = data.readUInt32LE(offset + 42);
    const name = data.toString('utf8', offset + 46, offset + 46 + nameLength);
    offset += 46 + nameLength + extraLength + commentLength;

    if (name.endsWith('/')) continue;
    if (compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) throw new Error(`The zip archive uses zip64 for ${name}, which this reader cannot read.`);
    if (size > MAX_ENTRY_BYTES) throw new Error(`${name} in the zip archive has ${size} bytes, which is more than the limit of ${MAX_ENTRY_BYTES}.`);
    if (data.readUInt32LE(localOffset) !== LOCAL_HEADER) throw new Error(`The zip archive has a damaged header for ${name}.`);

    // The local header can have another extra field than the central directory.
    const start = localOffset + 30 + data.readUInt16LE(localOffset + 26) + data.readUInt16LE(localOffset + 28);
    const packed = data.subarray(start, start + compressedSize);
    if (method === 0) files.set(name, Buffer.from(packed));
    else if (method === 8) files.set(name, inflateRawSync(packed, { maxOutputLength: MAX_ENTRY_BYTES }));
    else throw new Error(`${name} in the zip archive uses the compression method ${method}, which this reader cannot read.`);
  }
  return files;
}

function findEndOfDirectory(data: Buffer): number {
  // The record has 22 bytes and a comment of at most 65535 bytes.
  const lowest = Math.max(0, data.length - 22 - 0xffff);
  for (let offset = data.length - 22; offset >= lowest; offset--) {
    if (data.readUInt32LE(offset) === END_OF_DIRECTORY) return offset;
  }
  throw new Error('The data is not a zip archive.');
}
