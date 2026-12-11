import fs from "fs";
import fsp from "fs/promises";
import os from "os";
import path from "path";
import type { KeepScans, NodeKind, RootChoice } from "../shared/types";

// Where scan data lives. Defaults to the OS temp dir, which is usually on the
// system drive — the drive most often being scanned — so the user can move it
// (the app asks when space runs short). Stored in the home dir so the stdio
// MCP server, a separate process, finds the same location.
const SETTINGS_PATH = path.join(os.homedir(), ".disk-space-visualizer", "settings.json");
const STORE_DIRNAME = "disk-space-visualizer-scans";
export const DEFAULT_SCAN_ROOT = path.join(os.tmpdir(), STORE_DIRNAME);

interface Settings {
  scanRoot?: string | null;
  mcpEnabled?: boolean;
  keepScans?: KeepScans;
}

function readSettings(): Settings {
  try {
    return JSON.parse(fs.readFileSync(SETTINGS_PATH, "utf8")) as Settings;
  } catch {
    return {}; // No settings yet, or unreadable: defaults.
  }
}

async function writeSettings(patch: Settings): Promise<void> {
  await fsp.mkdir(path.dirname(SETTINGS_PATH), { recursive: true });
  await fsp.writeFile(SETTINGS_PATH, JSON.stringify({ ...readSettings(), ...patch }, null, 2));
}

function loadScanRoot(): string {
  const { scanRoot } = readSettings();
  return typeof scanRoot === "string" && path.isAbsolute(scanRoot) ? scanRoot : DEFAULT_SCAN_ROOT;
}

/** Read per call so the stdio MCP process picks up a toggle made in the app. */
export function isMcpEnabled(): boolean {
  return readSettings().mcpEnabled !== false;
}

export function setMcpEnabled(enabled: boolean): Promise<void> {
  return writeSettings({ mcpEnabled: enabled });
}

const KEEP_SCANS: KeepScans[] = ["quit", "1d", "3d", "7d", "next"];
export const DEFAULT_KEEP_SCANS: KeepScans = "1d";

/** How long the saved scan stays on disk; see pruneScanData in scan-engine.ts. */
export function getKeepScans(): KeepScans {
  const { keepScans } = readSettings();
  return keepScans && KEEP_SCANS.includes(keepScans) ? keepScans : DEFAULT_KEEP_SCANS;
}

export function setKeepScans(value: unknown): Promise<void> {
  if (!KEEP_SCANS.includes(value as KeepScans)) {
    throw Object.assign(new Error(`keepScans must be one of ${KEEP_SCANS.join(", ")}`), { statusCode: 400 });
  }
  return writeSettings({ keepScans: value as KeepScans });
}

// `let` exports are live bindings: importers see the new value after setScanRoot.
export let SCAN_ROOT = loadScanRoot();
export let CRASH_ROOT = path.join(SCAN_ROOT, "crash-reports");

/**
 * Points scan storage at `<folder>/disk-space-visualizer-scans` (or back to
 * the default when folder is null), after checking it is writable, and
 * persists the choice. Returns the previous root.
 */
export async function setScanRoot(folder: string | null): Promise<string> {
  const next = folder ? path.join(path.resolve(folder), STORE_DIRNAME) : DEFAULT_SCAN_ROOT;
  await fsp.mkdir(next, { recursive: true });
  const probe = path.join(next, `.write-test-${process.pid}`);
  await fsp.writeFile(probe, "ok");
  await fsp.rm(probe, { force: true });

  await writeSettings({ scanRoot: next === DEFAULT_SCAN_ROOT ? null : next });
  const previous = SCAN_ROOT;
  SCAN_ROOT = next;
  CRASH_ROOT = path.join(SCAN_ROOT, "crash-reports");
  return previous;
}

/** Bytes available to this user on the volume holding `dir` (or its nearest existing parent). */
export async function freeBytes(dir: string): Promise<number> {
  let target = dir;
  while (!(await pathExists(target))) {
    const parent = path.dirname(target);
    if (parent === target) break;
    target = parent;
  }
  const stats = await fsp.statfs(target);
  return stats.bavail * stats.bsize;
}

// This module runs both from source (server/fs-utils.ts, via tsx in dev) and
// from compiled output nested one level deeper (dist-server/server/fs-utils.js),
// so a fixed "../.." relative to __dirname can't reach the project root in both
// cases. Walk up until we find package.json instead — present at the project
// root in dev, and bundled alongside dist/dist-server in the packaged app too.
export function findProjectRoot(startDir: string): string {
  let dir = startDir;
  for (;;) {
    if (fs.existsSync(path.join(dir, "package.json"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return startDir;
    dir = parent;
  }
}

export const PROJECT_ROOT = findProjectRoot(__dirname);

const SCAN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Every scan file path is built here, from ids that arrive over the API and
 * MCP. Scan ids are UUIDs; anything else ("../../x") would reach outside the
 * scan store, so it is refused as an unknown scan.
 */
export function scanDir(id: string): string {
  if (typeof id !== "string" || !SCAN_ID.test(id)) {
    throw Object.assign(new Error("Scan not found"), { statusCode: 404 });
  }
  return path.join(SCAN_ROOT, id);
}

export function snapshotPath(id: string): string {
  return path.join(scanDir(id), "meta.json");
}

/** pid of the process running the scan; lets other processes (the MCP
 * server, a second app instance) tell a live scan from an orphaned one. */
export function ownerPath(id: string): string {
  return path.join(scanDir(id), "owner.json");
}

/** Every entry of the scan, as binary chunks; see scan-store.ts. */
export function entriesPath(id: string): string {
  return path.join(scanDir(id), "entries.bin");
}

/** Folder index (sizes, totals, where each folder's entries are); see scan-store.ts. */
export function dirsIndexPath(id: string): string {
  return path.join(scanDir(id), "dirs.bin");
}

export function errorsPath(id: string): string {
  return path.join(scanDir(id), "errors.json");
}

/** Paths moved to Trash after the scan settled; see server/trashed.ts. */
export function trashedPath(id: string): string {
  return path.join(scanDir(id), "trashed.json");
}

export function expandHome(inputPath?: string | null): string {
  if (!inputPath || typeof inputPath !== "string") return os.homedir();
  if (inputPath === "~") return os.homedir();
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) return path.join(os.homedir(), inputPath.slice(2));
  return inputPath;
}

/**
 * Absolute path for a folder the user typed. Relative paths resolve against
 * home, not process.cwd(): the packaged app's cwd is wherever it was launched
 * from, and the Windows portable build runs from the temp folder it unpacks
 * into. A bare drive ("C:") or drive-relative path ("C:Games") means the
 * current folder on that drive to Windows, which is that same temp folder for
 * the app's own drive, so it is read as the drive root instead.
 */
export function normalizeScanPath(inputPath?: string | null, platform: NodeJS.Platform = process.platform): string {
  const expanded = expandHome(typeof inputPath === "string" ? inputPath.trim() : inputPath);
  if (platform === "win32") {
    const drive = /^[a-zA-Z]:(?![\\/])/.exec(expanded);
    const rooted = drive ? `${drive[0]}\\${expanded.slice(2)}` : expanded;
    const resolved = path.win32.resolve(os.homedir(), rooted);
    // c:\ and C:\ are one drive; keep one spelling so a rescan matches it.
    return /^[a-z]:/.test(resolved) ? resolved[0]!.toUpperCase() + resolved.slice(1) : resolved;
  }
  return path.posix.resolve(os.homedir(), expanded);
}

export async function pathExists(absPath: string): Promise<boolean> {
  try {
    await fsp.access(absPath);
    return true;
  } catch {
    return false;
  }
}

async function getWindowsDriveRoots(): Promise<RootChoice[]> {
  if (process.platform !== "win32") return [];
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
  const checks = await Promise.all(
    letters.map(async (letter) => {
      const drivePath = `${letter}:\\`;
      return (await pathExists(drivePath)) ? { label: `${letter}: drive`, path: drivePath } : null;
    })
  );
  return checks.filter((item): item is RootChoice => item !== null);
}

export async function getRootChoices(): Promise<RootChoice[]> {
  const roots: RootChoice[] = [{ label: "Home", path: os.homedir() }];
  // In the desktop app cwd is not a project: the Windows portable build runs
  // from its temp unpack folder. Only the browser build (npm start) offers it.
  if (!process.versions.electron) roots.push({ label: "Current project", path: process.cwd() });

  if (process.platform === "win32") {
    const drives = await getWindowsDriveRoots();
    const homeDrive = path.parse(os.homedir()).root;
    for (const drive of drives) {
      if (!roots.some((item) => item.path.toLowerCase() === drive.path.toLowerCase())) {
        roots.push(drive);
      }
    }
    if (homeDrive && !roots.some((item) => item.path.toLowerCase() === homeDrive.toLowerCase())) {
      roots.push({ label: "System drive", path: homeDrive });
    }
    return roots;
  }

  roots.push({ label: process.platform === "darwin" ? "Macintosh HD" : "Filesystem root", path: "/" });
  if (process.platform === "darwin" && (await pathExists("/Applications"))) {
    roots.push({ label: "Applications", path: "/Applications" });
  }
  return roots;
}

export function inferKind(stats: fs.Stats): NodeKind {
  if (stats.isDirectory()) return "directory";
  if (stats.isFile()) return "file";
  if (stats.isSymbolicLink()) return "symlink";
  return "other";
}

export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

export async function readJsonFile<T>(filePath: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await fsp.readFile(filePath, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw error;
  }
}

export async function getContentType(filePath: string): Promise<string> {
  const ext = path.extname(filePath).toLowerCase();
  const map: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml; charset=utf-8",
    ".ico": "image/x-icon"
  };
  return map[ext] || "application/octet-stream";
}
