import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error The standalone release script has no TypeScript declarations.
import { checkNpm, checkRegistry, NotVerified } from "../scripts/release/registry.mjs";

const args = ["npm", "--name", "example", "--version", "1.2.3", "--dir", "."];
const postPublish = [...args, "--wait", "45", "--require-published"];
const url = "https://registry.invalid/attestations/example@1.2.3";

// Exercise the real npm metadata, attestation fetch and verification paths without touching a registry.
function npm(status: number, attestations: unknown[] = [], endpoint = url) {
  return vi.fn((options: object) =>
    checkNpm(options, {
      exec: () => JSON.stringify({ dist: { attestations: { url: endpoint } } }),
      fetchImpl: async () => Response.json({ attestations }, { status }),
      audit: () => {
        throw new Error("invalid signature");
      },
    }),
  );
}

describe("npm post-publish verification", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("shares the original deadline across listing and provenance delays and waits for verification", async () => {
    const check = npm(404);
    const verified = { published: true, note: "verified", sha512: "verified digest" };
    check.mockResolvedValueOnce({ published: false, note: "not listed" });
    const result = checkRegistry(postPublish, check);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(check).toHaveBeenCalledTimes(2);
    check.mockResolvedValueOnce(verified);
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(result).resolves.toMatchObject({ result: verified });
    expect(check).toHaveBeenCalledTimes(3);
  });

  it("fails closed when the bundle is still missing at the deadline", async () => {
    const check = npm(404);
    const rejected = expect(checkRegistry(postPublish, check)).rejects.toThrow(/404/);
    await vi.advanceTimersByTimeAsync(45_000);
    await rejected;
    expect(check).toHaveBeenCalledTimes(3);
  });

  it.each([
    [],
    ["--wait", "45"],
    ["--require-published"],
    ["--wait", "0", "--require-published"],
    ["--wait", "Infinity", "--require-published"],
    ["--wait", "45", "--requirePublished", "false"],
  ])("does not retry with incomplete flags %s", async (...flags) => {
    const check = npm(404);
    await expect(checkRegistry([...args, ...flags], check)).rejects.toBeInstanceOf(NotVerified);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("never retries an attestation error in another registry check", async () => {
    const check = npm(404);
    await expect(checkRegistry(["jsr", ...postPublish.slice(1)], check)).rejects.toBeInstanceOf(NotVerified);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("does not retry missing metadata, other HTTP statuses, absent SLSA or an invalid signature", async () => {
    for (const [check, reason] of [
      [npm(200, [], ""), /no provenance attestation/],
      [npm(403), /403/],
      [npm(200), /no SLSA provenance/],
      [npm(200, [{ predicateType: "https://slsa.dev/provenance/v1" }]), /invalid signature/],
    ] as const) {
      await expect(checkRegistry(postPublish, check)).rejects.toThrow(reason);
      expect(check).toHaveBeenCalledTimes(1);
    }
  });

  it("fails immediately on another verification error after a pending bundle", async () => {
    const check = npm(404);
    check
      .mockImplementationOnce(npm(404))
      .mockRejectedValueOnce(new NotVerified("npm", "example", "wrong release commit", "https://registry.invalid"));
    const rejected = expect(checkRegistry(postPublish, check)).rejects.toThrow(/wrong release commit/);
    await vi.advanceTimersByTimeAsync(30_000);
    await rejected;
    expect(check).toHaveBeenCalledTimes(2);
  });
});
