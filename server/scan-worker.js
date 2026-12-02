"use strict";
// Scan worker: enumerates directories using synchronous native fs calls.
// Sync-in-a-worker beats promise-based fs because each promise call pays a
// threadpool round-trip; readdirSync/lstatSync go straight to the syscall.
//
// The worker also encodes each entry as a binary record (see scan-store.ts)
// and posts one transferred buffer per chunk instead of per-entry objects:
// file nodes are write-only on the main thread (only directory nodes live in
// memory for drill-down/size propagation), so shipping objects for them would
// only add structured-clone and GC cost. Kept as plain JS so the same file
// runs under tsx in dev and from compiled dist-server output.

const fs = require("fs");
const path = require("path");
const { parentPort, workerData } = require("worker_threads");

const includeHidden = Boolean(workerData && workerData.includeHidden);
// Directories left out of the scan entirely: on macOS the /System/Volumes/Data
// twins of firmlinked folders (/Users, /Applications...), which a scan of /
// would otherwise walk and count twice.
const skipPaths = new Set((workerData && workerData.skipPaths) || []);
const CHUNK = 5000;
// Record layout, shared with scan-store.ts: u8 kind, f64 size, f64 mtimeMs,
// u16 name bytes, name.
const KIND_CODES = { file: 0, directory: 1, symlink: 2, other: 3, inaccessible: 4 };
const RECORD_FIXED_BYTES = 19;
let scratch = Buffer.allocUnsafe(1024 * 1024);
let used = 0;

function writeRecord(kind, size, mtimeMs, name) {
  const nameBytes = Buffer.byteLength(name);
  const need = used + RECORD_FIXED_BYTES + nameBytes;
  if (need > scratch.length) {
    const next = Buffer.allocUnsafe(Math.max(scratch.length * 2, need));
    scratch.copy(next, 0, 0, used);
    scratch = next;
  }
  scratch.writeUInt8(KIND_CODES[kind], used);
  scratch.writeDoubleLE(size, used + 1);
  scratch.writeDoubleLE(mtimeMs, used + 9);
  scratch.writeUInt16LE(nameBytes, used + 17);
  scratch.write(name, used + RECORD_FIXED_BYTES, nameBytes, "utf8");
  used = need;
}

function takeBody() {
  const body = new Uint8Array(used);
  body.set(scratch.subarray(0, used));
  used = 0;
  return body;
}

/**
 * @param {string} dirPath
 * @param {number} taskId
 */
function scanDirectory(dirPath, taskId) {
  let dirents;
  try {
    dirents = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch (error) {
    parentPort.postMessage({
      type: "dir",
      taskId,
      dirPath,
      body: null,
      dirEntries: [],
      entryCount: 0,
      fileCount: 0,
      fileBytes: 0,
      entryErrors: [],
      dirError: { code: (error && error.code) || "ERROR", message: (error && error.message) || String(error) },
      done: true
    });
    return;
  }

  used = 0;
  let dirEntries = [];
  let entryCount = 0;
  let fileCount = 0;
  let fileBytes = 0;
  let entryErrors = [];

  const post = (done) => {
    const body = takeBody();
    parentPort.postMessage({
      type: "dir",
      taskId,
      dirPath,
      body,
      dirEntries,
      entryCount,
      fileCount,
      fileBytes,
      entryErrors,
      dirError: null,
      done
    }, [body.buffer]);
    dirEntries = [];
    entryCount = 0;
    fileCount = 0;
    fileBytes = 0;
    entryErrors = [];
  };

  for (const dirent of dirents) {
    const name = dirent.name;
    if (!includeHidden && name.startsWith(".")) continue;

    const absPath = path.join(dirPath, name);
    if (skipPaths.has(absPath)) continue;
    let kind;
    let size = 0;
    let mtimeMs = 0;
    let errorCount = 0;

    try {
      const stats = fs.lstatSync(absPath);
      if (stats.isDirectory()) kind = "directory";
      else if (stats.isFile()) kind = "file";
      else if (stats.isSymbolicLink()) kind = "symlink";
      else kind = "other";
      // Space on disk, as du and Finder's "on disk" count it: sparse disk
      // images (Docker.raw, VM disks) and compressed files use less than their
      // length. Windows has no block count, so it falls back to the length.
      size = kind === "file" ? (typeof stats.blocks === "number" ? stats.blocks * 512 : stats.size) : 0;
      mtimeMs = stats.mtimeMs;
    } catch (error) {
      kind = "inaccessible";
      mtimeMs = Date.now();
      errorCount = 1;
      entryErrors.push({
        path: absPath,
        code: (error && error.code) || "ERROR",
        message: (error && error.message) || String(error)
      });
    }

    // Live totals for directories are overlaid from the in-memory dirs map
    // on read (enrichNode).
    writeRecord(kind, size, mtimeMs, name);

    entryCount += 1;
    if (kind === "file") {
      fileCount += 1;
      fileBytes += size;
    } else if (kind === "directory") {
      dirEntries.push({ name, mtimeMs });
    }

    if (entryCount >= CHUNK) post(false);
  }

  post(true);
}

parentPort.on("message", (message) => {
  if (message.type !== "scan") return;
  for (const task of message.tasks) {
    scanDirectory(task.dirPath, task.taskId);
  }
});
