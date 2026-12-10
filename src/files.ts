import { execFile } from "node:child_process";
import { constants, lstatSync, realpathSync } from "node:fs";
import { type FileHandle, lstat, open, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, parse, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** The API takes at most 3 MB of attachments per email; a larger file or combined total is refused. */
export const MAX_ATTACHMENT_BYTES = 3 * 1024 * 1024;

/** Shared per-email byte budget across all attachments of a single `emails_send` tool call. */
export interface AttachmentBudget {
  remaining: number;
}

/** Why a file cannot be attached (the message goes back to the model as a tool error). */
export class FileAccessError extends Error {
  override readonly name = "FileAccessError";
}

interface NodeId {
  dev: bigint;
  ino: bigint;
}

/**
 * Anchors each authorized `allowedDirs` list to the exact `(dev, ino)` chain from filesystem root down to every
 * authorized directory at authorization time (`resolveAllowedDirs` / `anchorAllowedDirs`), so a directory rename or
 * ancestor swap above the configured root is caught before descriptor-bound traversal begins.
 */
const anchoredDirLists = new WeakMap<readonly string[], Map<string, NodeId[]>>();

function joinPath(dir: string, segment: string): string {
  return dir.endsWith(sep) ? `${dir}${segment}` : `${dir}${sep}${segment}`;
}

function splitFromRoot(fullPath: string, label: string): { root: string; segments: string[] } {
  const { root } = parse(fullPath);
  if (!root || !fullPath.startsWith(root)) {
    throw new FileAccessError(`The attachment path ${label} is not valid.`);
  }
  const rest = fullPath.slice(root.length);
  const segments = rest ? rest.split(sep) : [];
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    throw new FileAccessError(`The attachment path ${label} is not valid.`);
  }
  return { root, segments };
}

function walkRootToDirSync(realDir: string): NodeId[] {
  const { root, segments } = splitFromRoot(realDir, realDir);
  const rootStat = lstatSync(root, { bigint: true });
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`--allowed-file-dirs: ${realDir} has an invalid root.`);
  }
  const chain: NodeId[] = [{ dev: rootStat.dev, ino: rootStat.ino }];
  let current = root;
  for (const segment of segments) {
    current = joinPath(current, segment);
    const st = lstatSync(current, { bigint: true });
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`--allowed-file-dirs: ${realDir} contains a symbolic link or non-directory ancestor.`);
    }
    chain.push({ dev: st.dev, ino: st.ino });
  }
  return chain;
}

/**
 * Local file attachment containment requires POSIX kernel `O_NOFOLLOW` + `O_DIRECTORY` descriptor-relative traversal
 * (Linux `/proc/self/fd/<dirfd>/<segment>` and macOS pinned-vnode single-segment traversal); platforms without kernel
 * `O_NOFOLLOW` / `O_DIRECTORY` (Windows, where libuv maps `O_NOFOLLOW` to `0`) are refused.
 */
export function assertPosixFileContainmentSupported(
  platform: NodeJS.Platform = process.platform,
  oNofollow: number = constants.O_NOFOLLOW ?? 0,
): void {
  if ((platform !== "linux" && platform !== "darwin") || oNofollow === 0 || (constants.O_DIRECTORY ?? 0) === 0) {
    throw new FileAccessError(
      "Local file attachments (--allowed-file-dirs) are only supported on POSIX systems with kernel O_NOFOLLOW (Linux and macOS); pass base64 `content` on Windows.",
    );
  }
}

/**
 * Captures and binds the root-to-directory `(dev, ino)` chain for each directory in `dirs` when a server starts with a
 * caller-supplied `allowedFileDirs` array that did not pass through `resolveAllowedDirs`. Returns an immutable frozen
 * list registered in `anchoredDirLists`.
 */
export function anchorAllowedDirs(dirs: readonly string[]): readonly string[] {
  const nonEmpty = dirs.filter((d) => d.trim().length > 0);
  if (nonEmpty.length === 0) return Object.freeze([]);
  assertPosixFileContainmentSupported();
  if (anchoredDirLists.has(dirs) && Object.isFrozen(dirs)) return dirs;
  const normalized: string[] = [];
  const anchors = new Map<string, NodeId[]>();
  for (const dir of nonEmpty) {
    const real = realpathSync(dir);
    const chain = walkRootToDirSync(real);
    if (!anchors.has(real)) {
      normalized.push(real);
      anchors.set(real, chain);
    }
  }
  const frozen = Object.freeze(normalized);
  anchoredDirLists.set(frozen, anchors);
  return frozen;
}

/**
 * The real paths of the directories files may be read from. Each must exist and be a directory; symlinks are resolved
 * now and the full root-to-directory `(dev, ino)` identity chain is anchored on the returned frozen array.
 */
export async function resolveAllowedDirs(dirs: readonly string[], cwd: string = process.cwd()): Promise<readonly string[]> {
  const nonEmpty = dirs.filter((d) => d.trim().length > 0);
  if (nonEmpty.length === 0) return Object.freeze([]);
  assertPosixFileContainmentSupported();
  const out: string[] = [];
  const anchors = new Map<string, NodeId[]>();
  for (const dir of nonEmpty) {
    let real: string;
    try {
      real = await realpath(resolve(cwd, dir));
    } catch {
      throw new Error(`--allowed-file-dirs: ${dir} does not exist.`);
    }
    if (!(await stat(real)).isDirectory()) throw new Error(`--allowed-file-dirs: ${dir} is not a directory.`);
    if (!anchors.has(real)) {
      anchors.set(real, walkRootToDirSync(real));
      out.push(real);
    }
  }
  const frozen = Object.freeze(out);
  anchoredDirLists.set(frozen, anchors);
  return frozen;
}

function inside(dir: string, file: string): boolean {
  const rel = relative(dir, file);
  return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

/**
 * Verifies that every path component from `/` down to `base` is still a non-symlink directory with the exact
 * `(dev, ino)` recorded when `base` was authorized, returning `base`'s anchored `(dev, ino)`.
 */
async function verifyAnchoredBase(base: string, anchorChain: readonly NodeId[], label: string): Promise<NodeId> {
  const { root, segments } = splitFromRoot(base, label);
  if (anchorChain.length !== segments.length + 1) {
    throw new FileAccessError(`${label} is outside the allowed directories.`);
  }
  const rootStat = await lstat(root, { bigint: true }).catch(() => null);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new FileAccessError(`${label} is outside the allowed directories.`);
  }
  if (rootStat.dev !== anchorChain[0]?.dev || rootStat.ino !== anchorChain[0]?.ino) {
    throw new FileAccessError(`${label} is outside the allowed directories.`);
  }
  let current = root;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const expected = anchorChain[i + 1];
    if (seg === undefined || expected === undefined) {
      throw new FileAccessError(`${label} is outside the allowed directories.`);
    }
    current = joinPath(current, seg);
    const st = await lstat(current, { bigint: true }).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isDirectory() || st.dev !== expected.dev || st.ino !== expected.ino) {
      throw new FileAccessError(`${label} is outside the allowed directories.`);
    }
  }
  const baseId = anchorChain[anchorChain.length - 1];
  if (!baseId) throw new FileAccessError(`${label} is outside the allowed directories.`);
  return baseId;
}

function splitRelativeSegments(base: string, realTarget: string, label: string): { dirs: string[]; leaf: string } {
  const rel = relative(base, realTarget);
  if (!rel || rel.startsWith(`..${sep}`) || rel === ".." || isAbsolute(rel)) {
    throw new FileAccessError(`${label} is outside the allowed directories.`);
  }
  const parts = rel.split(sep);
  if (
    parts.length === 0 ||
    parts.some((part) => part === "" || part === "." || part === ".." || part.includes("/") || part.includes("\\") || part.includes("\0"))
  ) {
    throw new FileAccessError(`The attachment path ${label} is not valid.`);
  }
  const leaf = parts[parts.length - 1];
  if (leaf === undefined) {
    throw new FileAccessError(`The attachment path ${label} is not valid.`);
  }
  return { dirs: parts.slice(0, -1), leaf };
}

/**
 * Linux kernel descriptor-relative traversal: opens `base` with `O_DIRECTORY | O_NOFOLLOW`, verifies its `(dev, ino)`
 * against the anchored directory identity (and re-verifies `base`'s root-to-base chain while the descriptor is pinned),
 * and steps one single segment at a time via `/proc/self/fd/<dirfd>/<segment>` with `O_NOFOLLOW` so the VFS jumps
 * directly to the pinned parent directory dentry on every hop and never re-walks ancestor pathnames.
 */
async function readViaLinuxProcFd(
  base: string,
  anchorChain: readonly NodeId[],
  relDirs: readonly string[],
  leaf: string,
  label: string,
  budget: AttachmentBudget,
): Promise<Buffer> {
  const dirFlags = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0);
  const fileFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const baseId = await verifyAnchoredBase(base, anchorChain, label);
  let curDir: FileHandle;
  try {
    curDir = await open(base, dirFlags);
  } catch {
    throw new FileAccessError(`${label} changed while opening; refusing.`);
  }
  try {
    const baseStat = await curDir.stat({ bigint: true });
    if (!baseStat.isDirectory() || baseStat.dev !== baseId.dev || baseStat.ino !== baseId.ino) {
      throw new FileAccessError(`${label} is outside the allowed directories.`);
    }
    await verifyAnchoredBase(base, anchorChain, label);

    for (const seg of relDirs) {
      let nextDir: FileHandle;
      try {
        nextDir = await open(`/proc/self/fd/${curDir.fd}/${seg}`, dirFlags);
      } catch {
        throw new FileAccessError(`${label} changed while opening; refusing.`);
      }
      await curDir.close().catch(() => {});
      curDir = nextDir;
    }

    let fileHandle: FileHandle;
    try {
      fileHandle = await open(`/proc/self/fd/${curDir.fd}/${leaf}`, fileFlags);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EISDIR") throw new FileAccessError(`${label} is not a file.`);
      if (code === "ENOENT") throw new FileAccessError(`No file at ${label}.`);
      throw new FileAccessError(`${label} changed while opening; refusing.`);
    }
    try {
      const info = await fileHandle.stat({ bigint: true });
      if (!info.isFile()) throw new FileAccessError(`${label} is not a file.`);
      if (info.nlink < 1n) throw new FileAccessError(`${label} changed while opening; refusing.`);
      const fdPath = await realpath(`/proc/self/fd/${fileHandle.fd}`).catch(() => null);
      if (!fdPath || !inside(base, fdPath)) {
        throw new FileAccessError(`${label} is outside the allowed directories.`);
      }
      const fileSize = Number(info.size);
      if (fileSize > MAX_ATTACHMENT_BYTES) {
        throw new FileAccessError(`${label} is over the 3 MB attachment limit.`);
      }
      if (fileSize > budget.remaining) {
        throw new FileAccessError(`${label} exceeds the 3 MB per-email attachment limit.`);
      }
      const chunks: Buffer[] = [];
      const scratch = Buffer.allocUnsafe(65_536);
      for (;;) {
        const { bytesRead } = await fileHandle.read(scratch, 0, scratch.length, null);
        if (bytesRead === 0) break;
        budget.remaining -= bytesRead;
        if (budget.remaining < 0) {
          throw new FileAccessError(`${label} exceeds the 3 MB per-email attachment limit.`);
        }
        chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
      }
      return Buffer.concat(chunks);
    } finally {
      await fileHandle.close().catch(() => {});
    }
  } finally {
    await curDir.close().catch(() => {});
  }
}

/**
 * macOS pinned-vnode single-segment traversal executed in an isolated helper process (so the MCP server's own `cwd` is
 * never mutated): pins the kernel `cwd` vnode to `base` (verified against `baseId`), advances one slash-free directory
 * segment at a time by proving `openSync(seg, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)` yields unique non-symlink child
 * directory `(dev, ino)` and immediately verifying `statSync(".")` equals that exact `(dev, ino)` after `chdir(seg)`
 * (directories have no hard links on POSIX/APFS), and finally opens the slash-free `leaf` directly against the pinned
 * parent `cwd` vnode with `openSync(leaf, O_RDONLY | O_NOFOLLOW)` — zero multi-component pathname opens.
 */
const DARWIN_SINGLE_SEGMENT_WALKER = `
const fs = require("node:fs");
const path = require("node:path");
const cfg = JSON.parse(process.argv[1]);
const fail = (tag) => { process.stderr.write(tag); process.exit(2); };
const dirFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
const fileFlags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | (fs.constants.O_NONBLOCK || 0);
const openDirFds = [];
const chain = [];
const closeDirs = () => {
  while (openDirFds.length > 0) {
    const fd = openDirFds.pop();
    try { fs.closeSync(fd); } catch {}
  }
};
try {
  let baseFd;
  try { baseFd = fs.openSync(cfg.base, dirFlags); } catch { fail("CHANGED"); }
  openDirFds.push(baseFd);
  const baseSt = fs.fstatSync(baseFd, { bigint: true });
  if (!baseSt.isDirectory() || String(baseSt.dev) !== cfg.dev || String(baseSt.ino) !== cfg.ino) fail("OUTSIDE");
  try { process.chdir(cfg.base); } catch { fail("CHANGED"); }
  const dot0 = fs.statSync(".", { bigint: true });
  if (dot0.dev !== baseSt.dev || dot0.ino !== baseSt.ino) fail("OUTSIDE");
  chain.push({ dev: baseSt.dev, ino: baseSt.ino });

  const nul = String.fromCharCode(0);
  for (const seg of cfg.dirs) {
    if (!seg || seg === "." || seg === ".." || seg.includes("/") || seg.includes(nul)) fail("INVALID");
    let fd;
    try { fd = fs.openSync(seg, dirFlags); } catch { fail("CHANGED"); }
    openDirFds.push(fd);
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isDirectory()) fail("CHANGED");
    try { process.chdir(seg); } catch { fail("CHANGED"); }
    const dot = fs.statSync(".", { bigint: true });
    if (dot.dev !== st.dev || dot.ino !== st.ino) fail("CHANGED");
    chain.push({ dev: st.dev, ino: st.ino });
  }

  const leaf = cfg.leaf;
  if (!leaf || leaf === "." || leaf === ".." || leaf.includes("/") || leaf.includes(nul)) fail("INVALID");
  let ffd;
  try {
    ffd = fs.openSync(leaf, fileFlags);
  } catch (err) {
    if (err && err.code === "EISDIR") fail("NOT_FILE");
    if (err && err.code === "ENOENT") fail("NOENT");
    fail("CHANGED");
  }
  try {
    const info = fs.fstatSync(ffd, { bigint: true });
    if (!info.isFile()) fail("NOT_FILE");
    if (info.nlink < 1n) fail("CHANGED");

    // Post-open descendant containment proof while ffd AND every traversed directory descriptor d_0..d_K remain open:
    // 1. Confirm the opened file is still linked as non-symlink leaf inside the current parent directory d_K.
    let leafLink;
    try { leafLink = fs.lstatSync(leaf, { bigint: true }); } catch { fail("CHANGED"); }
    if (leafLink.isSymbolicLink() || leafLink.dev !== info.dev || leafLink.ino !== info.ino) fail("CHANGED");

    // 2. Confirm kernel vnode path (getcwd / vn_getpath) of d_K matches the expected authorized descendant path.
    const expectedLeafDir = cfg.dirs.length === 0 ? cfg.base : path.posix.join(cfg.base, ...cfg.dirs);
    if (process.cwd() !== expectedLeafDir) fail("OUTSIDE");

    // 3. Walk ".." upward from d_K back to d_0 (base), proving an unbroken live parent-child (dev, ino) chain at open time.
    for (let idx = chain.length - 1; idx >= 1; idx--) {
      const curDot = fs.statSync(".", { bigint: true });
      if (curDot.dev !== chain[idx].dev || curDot.ino !== chain[idx].ino) fail("OUTSIDE");
      const parentSt = fs.lstatSync("..", { bigint: true });
      if (parentSt.isSymbolicLink() || !parentSt.isDirectory() || parentSt.dev !== chain[idx - 1].dev || parentSt.ino !== chain[idx - 1].ino) {
        fail("OUTSIDE");
      }
      try { process.chdir(".."); } catch { fail("OUTSIDE"); }
      const stepped = fs.statSync(".", { bigint: true });
      if (stepped.dev !== chain[idx - 1].dev || stepped.ino !== chain[idx - 1].ino) fail("OUTSIDE");
    }

    // 4. Confirm d_0 is still at cfg.base and every ancestor from "/" down to cfg.base still matches its anchored (dev, ino).
    if (process.cwd() !== cfg.base) fail("OUTSIDE");
    const rootSt = fs.lstatSync(cfg.root, { bigint: true });
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory() || String(rootSt.dev) !== cfg.anchorChain[0].dev || String(rootSt.ino) !== cfg.anchorChain[0].ino) {
      fail("OUTSIDE");
    }
    let curAnc = cfg.root;
    for (let i = 0; i < cfg.baseSegments.length; i++) {
      curAnc = path.posix.join(curAnc, cfg.baseSegments[i]);
      const ancSt = fs.lstatSync(curAnc, { bigint: true });
      const exp = cfg.anchorChain[i + 1];
      if (ancSt.isSymbolicLink() || !ancSt.isDirectory() || String(ancSt.dev) !== exp.dev || String(ancSt.ino) !== exp.ino) {
        fail("OUTSIDE");
      }
    }

    const size = Number(info.size);
    if (size > cfg.maxBytes) fail("OVER_MAX");
    if (size > cfg.remaining) fail("OVER_BUDGET");
    const buf = Buffer.allocUnsafe(65536);
    let total = 0;
    for (;;) {
      const n = fs.readSync(ffd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > cfg.maxBytes) fail("OVER_MAX");
      if (total > cfg.remaining) fail("OVER_BUDGET");
      let off = 0;
      while (off < n) {
        const written = fs.writeSync(1, buf, off, n - off);
        if (written <= 0) fail("CHANGED");
        off += written;
      }
    }
  } finally {
    try { fs.closeSync(ffd); } catch {}
  }
} finally {
  closeDirs();
}
`;

async function readViaDarwinPinnedCwd(
  base: string,
  anchorChain: readonly NodeId[],
  relDirs: readonly string[],
  leaf: string,
  label: string,
  budget: AttachmentBudget,
): Promise<Buffer> {
  const baseId = await verifyAnchoredBase(base, anchorChain, label);
  const { root, segments: baseSegments } = splitFromRoot(base, label);
  const payload = JSON.stringify({
    base,
    root,
    baseSegments,
    anchorChain: anchorChain.map((n) => ({ dev: String(n.dev), ino: String(n.ino) })),
    dev: String(baseId.dev),
    ino: String(baseId.ino),
    dirs: relDirs,
    leaf,
    maxBytes: MAX_ATTACHMENT_BYTES,
    remaining: budget.remaining,
  });
  let stdout: Buffer;
  try {
    const res = await execFileAsync(process.execPath, ["-e", DARWIN_SINGLE_SEGMENT_WALKER, payload], {
      encoding: "buffer",
      maxBuffer: MAX_ATTACHMENT_BYTES + 65_536,
      timeout: 15_000,
    });
    stdout = res.stdout;
  } catch (error) {
    const stderr = Buffer.isBuffer((error as { stderr?: unknown }).stderr)
      ? ((error as { stderr: Buffer }).stderr.toString("utf8") ?? "")
      : String((error as { stderr?: unknown }).stderr ?? "");
    if (stderr.includes("OUTSIDE")) {
      throw new FileAccessError(`${label} is outside the allowed directories.`);
    }
    if (stderr.includes("NOT_FILE")) {
      throw new FileAccessError(`${label} is not a file.`);
    }
    if (stderr.includes("NOENT")) {
      throw new FileAccessError(`No file at ${label}.`);
    }
    if (stderr.includes("OVER_MAX")) {
      throw new FileAccessError(`${label} is over the 3 MB attachment limit.`);
    }
    if (stderr.includes("OVER_BUDGET")) {
      throw new FileAccessError(`${label} exceeds the 3 MB per-email attachment limit.`);
    }
    throw new FileAccessError(`${label} changed while opening; refusing.`);
  }
  await verifyAnchoredBase(base, anchorChain, label);
  budget.remaining -= stdout.byteLength;
  if (budget.remaining < 0) {
    throw new FileAccessError(`${label} exceeds the 3 MB per-email attachment limit.`);
  }
  return stdout;
}

/**
 * Reads a file for an attachment, only from inside an anchored `allowedDirs` list (returned by `resolveAllowedDirs` or
 * `anchorAllowedDirs` on POSIX systems with kernel `O_NOFOLLOW` + `O_DIRECTORY`). Fails closed if `allowedDirs` is not
 * anchored, verifies the anchored root-to-base `(dev, ino)` chain, and opens the target via descriptor-bound
 * single-segment `O_NOFOLLOW` traversal beneath the authorized directory without multi-component pathname opens.
 */
export async function readAllowedFile(
  path: string,
  allowedDirs: readonly string[],
  budget: AttachmentBudget = { remaining: MAX_ATTACHMENT_BYTES },
): Promise<{ filename: string; content: string }> {
  if (allowedDirs.length === 0) {
    throw new FileAccessError("File attachments are off. Start isent-mcp with --allowed-file-dirs <dirs> to allow them.");
  }
  assertPosixFileContainmentSupported();
  if (path.includes("\0")) throw new FileAccessError("The attachment path is not valid.");
  const anchors = anchoredDirLists.get(allowedDirs);
  if (!anchors) {
    throw new FileAccessError("Allowed directories must be anchored via resolveAllowedDirs.");
  }
  const firstDir = allowedDirs[0];
  if (firstDir === undefined) {
    throw new FileAccessError("File attachments are off. Start isent-mcp with --allowed-file-dirs <dirs> to allow them.");
  }
  const requested = resolve(firstDir, path);
  const requestedStat = await lstat(requested).catch(() => null);
  if (requestedStat?.isDirectory()) {
    if (!allowedDirs.some((dir) => inside(dir, requested))) {
      throw new FileAccessError(`${path} is outside the allowed directories (${allowedDirs.join(", ")}).`);
    }
    throw new FileAccessError(`${path} is not a file.`);
  }
  let real: string;
  try {
    real = await realpath(requested);
  } catch {
    throw new FileAccessError(`No file at ${path}.`);
  }
  const base = allowedDirs.find((dir) => inside(dir, real));
  if (!base) {
    throw new FileAccessError(`${path} is outside the allowed directories (${allowedDirs.join(", ")}).`);
  }
  const anchorChain = anchors.get(base);
  if (!anchorChain) {
    throw new FileAccessError(`${path} is outside the allowed directories (${allowedDirs.join(", ")}).`);
  }
  const { dirs: relDirs, leaf } = splitRelativeSegments(base, real, path);
  const bytes =
    process.platform === "linux"
      ? await readViaLinuxProcFd(base, anchorChain, relDirs, leaf, path, budget)
      : await readViaDarwinPinnedCwd(base, anchorChain, relDirs, leaf, path, budget);
  return { filename: basename(requested), content: bytes.toString("base64") };
}
