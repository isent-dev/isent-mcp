import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
  assertPosixFileContainmentSupported,
  FileAccessError,
  MAX_ATTACHMENT_BYTES,
  readAllowedFile,
  resolveAllowedDirs,
} from "../src/files";

let base: string;
let allowed: string;
let outside: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "isent-mcp-files-")));
  allowed = join(base, "allowed");
  outside = join(base, "outside");
  mkdirSync(join(allowed, "nested"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(allowed, "invoice.pdf"), "pdf");
  writeFileSync(join(allowed, "nested", "terms.txt"), "terms");
  writeFileSync(join(outside, "secret.txt"), "secret");
  writeFileSync(join(allowed, "big.bin"), Buffer.alloc(MAX_ATTACHMENT_BYTES + 1));
  symlinkSync(join(outside, "secret.txt"), join(allowed, "link-out.txt"));
  symlinkSync(outside, join(allowed, "dir-out"));
  symlinkSync(join(allowed, "nested", "terms.txt"), join(allowed, "link-in.txt"));
  symlinkSync(allowed, join(base, "allowed-link"));
});

const b64 = (text: string) => Buffer.from(text).toString("base64");

describe("resolveAllowedDirs", () => {
  it("resolves real paths and refuses what is not a directory", async () => {
    expect(await resolveAllowedDirs([join(base, "allowed-link"), allowed, ""])).toEqual([allowed]);
    await expect(resolveAllowedDirs([join(base, "missing")])).rejects.toThrow(/does not exist/);
    await expect(resolveAllowedDirs([join(allowed, "invoice.pdf")])).rejects.toThrow(/not a directory/);
  });
});

describe("readAllowedFile", () => {
  it("reads a file inside an allowed directory, by absolute or relative path", async () => {
    const dirs = await resolveAllowedDirs([allowed]);
    expect(await readAllowedFile(join(allowed, "invoice.pdf"), dirs)).toEqual({ filename: "invoice.pdf", content: b64("pdf") });
    expect(await readAllowedFile("nested/terms.txt", dirs)).toEqual({ filename: "terms.txt", content: b64("terms") });
  });

  it("follows a symlink that stays inside, keeping the link's name", async () => {
    const dirs = await resolveAllowedDirs([allowed]);
    expect(await readAllowedFile("link-in.txt", dirs)).toEqual({ filename: "link-in.txt", content: b64("terms") });
  });

  it.each([
    ["a file outside", () => join(outside, "secret.txt")],
    ["a .. escape", () => "../outside/secret.txt"],
    ["a symlinked file that points outside", () => "link-out.txt"],
    ["a symlinked directory that points outside", () => "dir-out/secret.txt"],
  ])("refuses %s", async (_, path) => {
    const dirs = await resolveAllowedDirs([allowed]);
    await expect(readAllowedFile(path(), dirs)).rejects.toThrow(/outside the allowed directories/);
  });

  it("refuses every file when no directory is allowed", async () => {
    await expect(readAllowedFile(join(allowed, "invoice.pdf"), [])).rejects.toThrow(/--allowed-file-dirs/);
  });

  it("refuses directories, missing files, files over 3 MB, combined attachments over 3 MB and NUL bytes", async () => {
    const dirs = await resolveAllowedDirs([allowed]);
    await expect(readAllowedFile("nested", dirs)).rejects.toThrow(/not a file/);
    await expect(readAllowedFile("missing.txt", dirs)).rejects.toThrow(/No file/);
    await expect(readAllowedFile("big.bin", dirs)).rejects.toThrow(/3 MB/);
    await expect(readAllowedFile("invoice.pdf\0.txt", dirs)).rejects.toBeInstanceOf(FileAccessError);
    await expect(readAllowedFile(allowed, dirs)).rejects.toThrow(/outside/);
    writeFileSync(join(allowed, "two-mb.bin"), Buffer.alloc(2 * 1024 * 1024));
    const budget = { remaining: MAX_ATTACHMENT_BYTES };
    await readAllowedFile("two-mb.bin", dirs, budget);
    await expect(readAllowedFile("two-mb.bin", dirs, budget)).rejects.toThrow(/3 MB/);

    // A FIFO / named pipe is opened non-blocking (O_NONBLOCK) and promptly rejected as non-regular without stalling.
    const fifo = join(allowed, "pipe.fifo");
    execFileSync("mkfifo", [fifo]);
    await expect(readAllowedFile("pipe.fifo", dirs)).rejects.toThrow(/not a file/);
  });

  it("refuses files if an ancestor directory above the authorized root is swapped (by symlink or directory rename)", async () => {
    const swapRoot = realpathSync(mkdtempSync(join(tmpdir(), "isent-mcp-swap-")));
    const parent = join(swapRoot, "parent");
    const evilParent = join(swapRoot, "evil-parent");
    mkdirSync(join(parent, "allowed"), { recursive: true });
    mkdirSync(join(evilParent, "allowed"), { recursive: true });
    writeFileSync(join(parent, "allowed", "doc.txt"), "safe");
    writeFileSync(join(evilParent, "allowed", "doc.txt"), "evil");

    const dirs = await resolveAllowedDirs([join(parent, "allowed")]);
    expect(await readAllowedFile("doc.txt", dirs)).toEqual({ filename: "doc.txt", content: b64("safe") });

    // 1. Symlink swap of the parent directory above the authorized root.
    const parentBackup = join(swapRoot, "parent-backup");
    renameSync(parent, parentBackup);
    symlinkSync(evilParent, parent);
    await expect(readAllowedFile("doc.txt", dirs)).rejects.toThrow(/outside the allowed directories/);
    unlinkSync(parent);

    // 2. Non-symlink directory rename swap of the parent directory above the authorized root.
    renameSync(evilParent, parent);
    await expect(readAllowedFile("doc.txt", dirs)).rejects.toThrow(/outside the allowed directories/);

    // Restoring the original authorized parent directory restores access.
    renameSync(parent, evilParent);
    renameSync(parentBackup, parent);
    expect(await readAllowedFile("doc.txt", dirs)).toEqual({ filename: "doc.txt", content: b64("safe") });

    // Frozen authorized list cannot be mutated, unanchored lists fail closed, and platforms lacking O_NOFOLLOW fail closed.
    expect(() => (dirs as string[]).push(outside)).toThrow(TypeError);
    await expect(readAllowedFile("doc.txt", [join(parent, "allowed")])).rejects.toThrow(/anchored/);
    await expect(readAllowedFile("doc.txt", [...dirs, outside])).rejects.toThrow(/anchored/);
    expect(() => assertPosixFileContainmentSupported("win32", 0)).toThrow(/POSIX systems with kernel O_NOFOLLOW/);

    // Multi-level nested descendant traversal succeeds when intact and fails closed if a descendant directory moves outside base.
    const deepDir = join(parent, "allowed", "a", "b", "c");
    mkdirSync(deepDir, { recursive: true });
    writeFileSync(join(deepDir, "deep.txt"), "deep-ok");
    expect(await readAllowedFile("a/b/c/deep.txt", dirs)).toEqual({ filename: "deep.txt", content: b64("deep-ok") });
    const escapedDest = join(swapRoot, "escaped-b");
    renameSync(join(parent, "allowed", "a", "b"), escapedDest);
    symlinkSync(escapedDest, join(parent, "allowed", "a", "b"));
    await expect(readAllowedFile("a/b/c/deep.txt", dirs)).rejects.toThrow(/outside the allowed directories/);
  });
});
