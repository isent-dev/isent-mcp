import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("workspace stdio", () => {
  it.skipIf(process.platform === "win32")(
    "forwards authorized tools from a saved CLI session",
    async () => {
      const directory = await mkdtemp(join(tmpdir(), "isent-mcp-workspace-"));
      const calls: { method: string; authorization: string | undefined; readOnly: string | null }[] = [];
      const server = createServer(async (request, response) => {
        if (!request.url || request.method !== "POST") return void response.writeHead(405).end();
        const endpoint = new URL(request.url, "http://127.0.0.1");
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          id?: string | number;
          method: string;
          params?: { protocolVersion?: string };
        };
        calls.push({ method: rpc.method, authorization: request.headers.authorization, readOnly: endpoint.searchParams.get("read_only") });
        if (rpc.id === undefined) return void response.writeHead(202).end();
        const envelope = { jsonrpc: "2.0", id: rpc.id };
        response.writeHead(200, { "content-type": "application/json" });
        if (rpc.method === "initialize") {
          response.end(
            JSON.stringify({
              ...envelope,
              result: {
                protocolVersion: rpc.params?.protocolVersion,
                serverInfo: { name: "isent", version: "test" },
                capabilities: { tools: {} },
              },
            }),
          );
        } else if (rpc.method === "tools/list") {
          response.end(
            JSON.stringify({
              ...envelope,
              result: { tools: [{ name: "inboxes_list", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] },
            }),
          );
        } else if (rpc.method === "tools/call") {
          response.end(JSON.stringify({ ...envelope, result: { content: [{ type: "text", text: "workspace reply" }] } }));
        } else {
          response.end(JSON.stringify({ ...envelope, error: { code: -32601, message: "Unsupported" } }));
        }
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = server.address();
      if (!port || typeof port === "string") throw new Error("Expected a TCP server");
      const origin = `http://127.0.0.1:${port.port}`;
      await writeFile(
        join(directory, "workspace-test.json"),
        JSON.stringify({
          origin,
          clientId: "test",
          accessToken: "is_oat_smoke",
          refreshToken: "is_ort_smoke",
          expiresAt: Date.now() + 3600_000,
        }),
        { mode: 0o600 },
      );
      const cli = join(__dirname, "../dist/cli.js");
      const child = spawn(process.env.NODE_BINARY ?? "node", [cli, "--workspace", "test", "--read-only"], {
        env: { PATH: process.env.PATH, ISENT_APP_URL: origin, ISENT_CONFIG_DIR: directory },
        stdio: "pipe",
      });
      const exited = new Promise<number | null>((resolve) => child.once("close", resolve));
      let output = "";
      let diagnostics = "";
      child.stdout.setEncoding("utf8").on("data", (text: string) => {
        output += text;
      });
      child.stderr.setEncoding("utf8").on("data", (text: string) => {
        diagnostics += text;
      });
      const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
      try {
        send({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
        });
        await expect.poll(() => output, { timeout: 10_000 }).toContain('"id":1');
        send({ jsonrpc: "2.0", method: "notifications/initialized" });
        send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
        await expect.poll(() => output).toContain("inboxes_list");
        send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "inboxes_list", arguments: {} } });
        await expect.poll(() => output).toContain("workspace reply");
        expect(calls.find((call) => call.method === "tools/call")).toMatchObject({ authorization: "Bearer is_oat_smoke", readOnly: "1" });
        child.stdin.end();
        expect(await exited, diagnostics).toBe(0);
        expect(output).not.toContain("is_oat_");
      } finally {
        child.kill();
        server.close();
        server.closeAllConnections();
        await rm(directory, { recursive: true, force: true });
      }
    },
    20_000,
  );
});
