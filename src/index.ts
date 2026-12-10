/**
 * `isent-mcp`: the isent MCP server, to embed in your own process. The `isent-mcp` command runs it over stdio.
 *
 *   import { serveStdio } from "@modelcontextprotocol/server/stdio";
 *   import { createIsentMcpServer } from "isent-mcp";
 *   serveStdio(() => createIsentMcpServer({ apiKey, allowDestructive: false }));
 */
export { FileAccessError, MAX_ATTACHMENT_BYTES, readAllowedFile, resolveAllowedDirs } from "./files";
export { API_VERSION, createIsentMcpServer, type IsentMcpServerOptions, PROTOCOL_VERSION, TOOLS } from "./server";
export { VERSION } from "./version";
