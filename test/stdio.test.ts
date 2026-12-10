import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The built server on Node. It used to process.exit(0) when stdin ended, which dropped every response byte a slow
// client had not read yet.
const cli = join(__dirname, "../dist/cli.js");

describe("stdio server (built, on Node)", () => {
  it("flushes the responses a slow client is still reading when stdin ends, then exits 0", async () => {
    if (!existsSync(cli)) throw new Error("Build the server first: bun run --filter isent-mcp build");
    // Every group, so each tools/list answer is large.
    const child = spawn(process.env.NODE_BINARY ?? "node", [cli, "--enable", "all"], {
      env: { PATH: process.env.PATH ?? "", ISENT_API_KEY: "is_test_stdio0123456789" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const code = new Promise<number | null>((resolve) => child.on("close", resolve));
    const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
    const chunks: Buffer[] = [];
    const text = () => Buffer.concat(chunks).toString("utf8");
    let wake = () => {};
    child.stdout.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      wake();
    });
    const until = (check: () => boolean) =>
      new Promise<void>((resolve) => {
        wake = () => check() && resolve();
        wake();
      });

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "slow-client", version: "1.0.0" } },
    });
    await until(() => text().includes("\n"));
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    // Six answers of about 80 KB each: far more than the pipe and this side's read buffer hold (about 128 KiB).
    for (let id = 2; id <= 7; id++) send({ jsonrpc: "2.0", id, method: "tools/list" });
    // The answers have started to arrive: stop reading, let the server finish writing them, hang up, and come back
    // for the rest much later.
    await until(() => text().length > text().indexOf("\n") + 1);
    child.stdout.pause();
    await new Promise((resolve) => setTimeout(resolve, 300));
    child.stdin.end();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    child.stdout.resume();
    expect(await code).toBe(0);

    const lines = text().trim().split("\n");
    expect(lines).toHaveLength(7);
    for (const [index, line] of lines.slice(1).entries()) {
      const list = JSON.parse(line) as { id: number; result: { tools: unknown[] } };
      expect(list.id).toBe(index + 2);
      expect(list.result.tools.length).toBeGreaterThan(40);
    }
    expect(text().length).toBeGreaterThan(3 * 128 * 1024);
  }, 30_000);

  it("exits 1 with the message on stderr when the key is missing", async () => {
    if (!existsSync(cli)) throw new Error("Build the server first: bun run --filter isent-mcp build");
    const child = spawn(process.env.NODE_BINARY ?? "node", [cli], { env: { PATH: process.env.PATH ?? "" }, stdio: "pipe" });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.stdin.end();
    expect(await new Promise((resolve) => child.on("close", resolve))).toBe(1);
    expect(stderr).toContain("set ISENT_API_KEY");
  });

  it("--list-tools follows --enable and ISENT_MCP_ENABLE, and an unknown group exits 1", async () => {
    if (!existsSync(cli)) throw new Error("Build the server first: bun run --filter isent-mcp build");
    const run = (args: string[], env: Record<string, string> = {}) =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
        const child = spawn(process.env.NODE_BINARY ?? "node", [cli, ...args], {
          env: { PATH: process.env.PATH ?? "", ...env },
          stdio: "pipe",
        });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
          stdout += chunk;
        });
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
          stderr += chunk;
        });
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });
    const plain = (await run(["--list-tools"])).stdout.split("\n");
    expect(plain).toContain("emails_send");
    expect(plain).not.toContain("webhooks_create");
    expect(plain).not.toContain("api_keys_list");
    const flag = (await run(["--list-tools", "--enable", "webhooks"])).stdout.split("\n");
    expect(flag).toContain("webhooks_create");
    expect(flag).not.toContain("webhooks_delete");
    const env = (await run(["--list-tools", "--allow-destructive"], { ISENT_MCP_ENABLE: "api-keys" })).stdout.split("\n");
    expect(env).toEqual(expect.arrayContaining(["api_keys_list", "api_keys_create", "api_keys_delete"]));
    expect(env).not.toContain("webhooks_create");
    const typo = await run(["--list-tools", "--enable", "webhook"]);
    expect(typo.code).toBe(1);
    expect(typo.stderr).toContain('unknown tool group "webhook"');
  }, 30_000);
});
