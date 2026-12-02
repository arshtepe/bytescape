// Binary scan store. A scan of a home folder (13M entries, 1.77M folders) took
// about 16 GB as NDJSON: every entry carried its full path and its parent's
// full path, and every line was written twice (nodes.ndjson plus one
// children/<hash>.ndjson per folder, each at least one disk block). This
// format keeps one copy and only the name, about 44 bytes per entry.
//
// entries.bin: chunks appended as the scan runs, one per worker message, so a
// folder's entries sit together (big folders span a few chunks).
//   chunk header: u32 record count, u32 body bytes
//   record: u8 kind, f64 size, f64 mtimeMs, u16 name bytes, name (UTF-8)
// dirs.bin: written when the scan settles (and after Trash), parents first.
//   magic "BSDIRS01", u32 folder count, then per folder:
//   i32 parent index (-1 for the root), f64 size, u32 totalChildren,
//   u32 errorCount, f64 mtimeMs (NaN = unknown), u16 name bytes,
//   u32 chunk count, f64 chunk offsets..., name (the root's is its full path)
import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import crypto from "crypto";
import type { NodeKind, ScanNode } from "../shared/types";

export const KINDS: NodeKind[] = ["file", "directory", "symlink", "other", "inaccessible"];
export const CHUNK_HEADER_BYTES = 8;
const RECORD_FIXED_BYTES = 19;
const DIRS_MAGIC = "BSDIRS01";

/** Chunk offsets of each folder's entries in entries.bin. One number for the
 * common single-chunk folder, so millions of folders don't each hold an array. */
export type ChunkOffsets = number | number[];

export interface ScanIndex {
  dirs: Map<string, ScanNode>;
  chunks: Map<string, ChunkOffsets>;
  /** chunk offset -> folder path; built on first full read, dropped on change. */
  owners?: Map<number, string>;
}

/** Same result as path.join(parent, name) for readdir names, without the normalizing cost. */
export function childPath(parent: string, name: string): string {
  return parent.endsWith(path.sep) ? parent + name : parent + path.sep + name;
}

export function addChunk(chunks: Map<string, ChunkOffsets>, dirPath: string, offset: number): void {
  const current = chunks.get(dirPath);
  if (current === undefined) chunks.set(dirPath, offset);
  else if (typeof current === "number") chunks.set(dirPath, [current, offset]);
  else current.push(offset);
}

export function offsetsOf(value: ChunkOffsets | undefined): number[] {
  if (value === undefined) return [];
  return typeof value === "number" ? [value] : value;
}

export function chunkHeader(count: number, bodyBytes: number): Buffer {
  const header = Buffer.allocUnsafe(CHUNK_HEADER_BYTES);
  header.writeUInt32LE(count, 0);
  header.writeUInt32LE(bodyBytes, 4);
  return header;
}

function decodeRecords(body: Buffer, parentPath: string, out: (node: ScanNode) => void): void {
  let at = 0;
  while (at + RECORD_FIXED_BYTES <= body.length) {
    const kind = KINDS[body.readUInt8(at)] ?? "other";
    const size = body.readDoubleLE(at + 1);
    const modifiedAt = body.readDoubleLE(at + 9);
    const nameBytes = body.readUInt16LE(at + 17);
    const name = body.toString("utf8", at + RECORD_FIXED_BYTES, at + RECORD_FIXED_BYTES + nameBytes);
    at += RECORD_FIXED_BYTES + nameBytes;
    out({
      path: childPath(parentPath, name),
      parentPath,
      name,
      kind,
      size,
      totalChildren: 0,
      errorCount: kind === "inaccessible" ? 1 : 0,
      modifiedAt
    });
  }
}

/** Entries of one folder. `limit` is how much of the file is known to be written. */
export async function readFolderEntries(file: string, offsets: number[], parentPath: string, limit = Infinity): Promise<ScanNode[]> {
  const nodes: ScanNode[] = [];
  if (!offsets.length) return nodes;
  let handle: fsp.FileHandle;
  try {
    handle = await fsp.open(file, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return nodes;
    throw error;
  }
  try {
    const header = Buffer.allocUnsafe(CHUNK_HEADER_BYTES);
    for (const offset of offsets) {
      if (offset >= limit) continue; // still in the writer's buffer
      const { bytesRead } = await handle.read(header, 0, CHUNK_HEADER_BYTES, offset);
      if (bytesRead < CHUNK_HEADER_BYTES) continue;
      const bodyBytes = header.readUInt32LE(4);
      const body = Buffer.allocUnsafe(bodyBytes);
      const read = await handle.read(body, 0, bodyBytes, offset + CHUNK_HEADER_BYTES);
      decodeRecords(body.subarray(0, read.bytesRead), parentPath, (node) => nodes.push(node));
    }
  } finally {
    await handle.close();
  }
  return nodes;
}

export function chunkOwners(index: ScanIndex, cache: boolean): Map<number, string> {
  if (index.owners) return index.owners;
  const owners = new Map<number, string>();
  for (const [dirPath, value] of index.chunks) {
    for (const offset of offsetsOf(value)) owners.set(offset, dirPath);
  }
  if (cache) index.owners = owners;
  return owners;
}

const READ_BLOCK = 8 * 1024 * 1024;

/**
 * Every stored entry, in file order. Chunks whose folder is no longer in the
 * index (it went to Trash) are skipped. Yields to the event loop between
 * blocks so the server stays responsive during a full pass.
 */
export async function forEachEntry(file: string, owners: Map<number, string>, limit: number, visit: (node: ScanNode) => void): Promise<void> {
  let handle: fsp.FileHandle;
  try {
    handle = await fsp.open(file, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    const end = Math.min(limit, (await handle.stat()).size);
    let pending = Buffer.alloc(0);
    let pendingAt = 0; // file offset of pending[0]
    let position = 0;
    while (position < end || pending.length >= CHUNK_HEADER_BYTES) {
      if (position < end) {
        const block = Buffer.allocUnsafe(Math.min(READ_BLOCK, end - position));
        const { bytesRead } = await handle.read(block, 0, block.length, position);
        if (!bytesRead) break;
        position += bytesRead;
        pending = pending.length ? Buffer.concat([pending, block.subarray(0, bytesRead)]) : block.subarray(0, bytesRead);
      }
      let at = 0;
      while (at + CHUNK_HEADER_BYTES <= pending.length) {
        const bodyBytes = pending.readUInt32LE(at + 4);
        const chunkEnd = at + CHUNK_HEADER_BYTES + bodyBytes;
        if (chunkEnd > pending.length) break;
        const owner = owners.get(pendingAt + at);
        if (owner !== undefined) decodeRecords(pending.subarray(at + CHUNK_HEADER_BYTES, chunkEnd), owner, visit);
        at = chunkEnd;
      }
      pendingAt += at;
      pending = pending.subarray(at);
      if (position >= end && at === 0) break; // truncated tail
    }
  } finally {
    await handle.close();
  }
}

/** Writes dirs.bin atomically. `dirs` iterates parents before children. */
export async function writeDirsIndex(file: string, index: ScanIndex): Promise<void> {
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const handle = await fsp.open(tmp, "w");
  try {
    const head = Buffer.alloc(12);
    head.write(DIRS_MAGIC, 0, "latin1");
    head.writeUInt32LE(index.dirs.size, 8);
    await handle.write(head);
    const position = new Map<string, number>();
    let block = Buffer.allocUnsafe(4 * 1024 * 1024);
    let used = 0;
    let count = 0;
    for (const [dirPath, dir] of index.dirs) {
      const offsets = offsetsOf(index.chunks.get(dirPath));
      const nameBytes = Buffer.byteLength(dir.name);
      const bytes = 34 + nameBytes + offsets.length * 8;
      if (used + bytes > block.length) {
        await handle.write(block, 0, used);
        used = 0;
        if (bytes > block.length) block = Buffer.allocUnsafe(bytes * 2);
      }
      const parentIndex = dir.parentPath ? position.get(dir.parentPath) ?? -1 : -1;
      block.writeInt32LE(parentIndex, used);
      block.writeDoubleLE(dir.size || 0, used + 4);
      block.writeUInt32LE(Math.min(dir.totalChildren || 0, 0xffffffff), used + 12);
      block.writeUInt32LE(Math.min(dir.errorCount || 0, 0xffffffff), used + 16);
      block.writeDoubleLE(dir.modifiedAt ?? NaN, used + 20);
      block.writeUInt16LE(nameBytes, used + 28);
      block.writeUInt32LE(offsets.length, used + 30);
      let at = used + 34;
      for (const offset of offsets) {
        block.writeDoubleLE(offset, at);
        at += 8;
      }
      block.write(dir.name, at, nameBytes, "utf8");
      used += bytes;
      position.set(dirPath, count);
      count += 1;
    }
    if (used) await handle.write(block, 0, used);
  } finally {
    await handle.close();
  }
  await fsp.rename(tmp, file);
}

/** Parses dirs.bin; null when the scan has none (interrupted, or an older format). */
export async function readDirsIndex(file: string): Promise<ScanIndex | null> {
  let data: Buffer;
  try {
    data = await fsp.readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (data.length < 12 || data.toString("latin1", 0, 8) !== DIRS_MAGIC) return null;
  const count = data.readUInt32LE(8);
  const dirs = new Map<string, ScanNode>();
  const chunks = new Map<string, ChunkOffsets>();
  const paths: string[] = new Array(count);
  let at = 12;
  for (let index = 0; index < count && at + 34 <= data.length; index += 1) {
    const parentIndex = data.readInt32LE(at);
    const size = data.readDoubleLE(at + 4);
    const totalChildren = data.readUInt32LE(at + 12);
    const errorCount = data.readUInt32LE(at + 16);
    const mtime = data.readDoubleLE(at + 20);
    const nameBytes = data.readUInt16LE(at + 28);
    const chunkCount = data.readUInt32LE(at + 30);
    at += 34;
    const offsets: number[] = [];
    for (let chunk = 0; chunk < chunkCount; chunk += 1) {
      offsets.push(data.readDoubleLE(at));
      at += 8;
    }
    const name = data.toString("utf8", at, at + nameBytes);
    at += nameBytes;
    const parentPath = parentIndex >= 0 ? (paths[parentIndex] as string) : "";
    const dirPath = parentIndex >= 0 ? childPath(parentPath, name) : name;
    paths[index] = dirPath;
    dirs.set(dirPath, {
      path: dirPath,
      parentPath,
      name,
      kind: "directory",
      size,
      totalChildren,
      errorCount,
      modifiedAt: Number.isNaN(mtime) ? null : mtime
    });
    if (offsets.length === 1) chunks.set(dirPath, offsets[0] as number);
    else if (offsets.length) chunks.set(dirPath, offsets);
  }
  return { dirs, chunks };
}

export function entriesFileExists(file: string): boolean {
  return fs.existsSync(file);
}
