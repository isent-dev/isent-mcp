#!/usr/bin/env node
/**
 * isent-mcp: the isent MCP server over stdio.
 *
 *   ISENT_API_KEY=is_live_... npx -y isent-mcp [--enable <groups>] [--read-only] [--allow-destructive] [--allowed-file-dirs <dirs>]
 */
import { delimiter } from "node:path";
import { parseArgs } from "node:util";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { resolveAllowedDirs } from "./files";
import { createIsentMcpServer, TOOLS } from "./server";
import { parseToolGroups, selectTools, TOOL_GROUPS } from "./tools/index";
import { VERSION } from "./version";
import { serveWorkspace } from "./workspace";

const GROUP_HELP = Object.entries(TOOL_GROUPS)
  .map(([name, description]) => `  ${name.padEnd(24)}  ${description}`)
  .join("\n");

const HELP = `isent-mcp ${VERSION}: the isent email API as MCP tools, over stdio.

Usage: isent-mcp [options]

By default the server registers the reads (except API keys and received mail) and the send group. Every other tool that changes
something is in a group that stays off until you enable it.

Options:
  --enable GROUPS           Also register these groups (comma-separated, repeatable; "all" for every group).
  --read-only               Register only the tools that change nothing (wins over --enable).
  --allow-destructive       Also register deletes, cancels and secret rotation, in the groups that are on.
  --allowed-file-dirs DIRS  Directories emails_send may attach files from on Linux and macOS (comma- or
                            "${delimiter}"-separated, repeatable). Without it (or on Windows), attachments must carry
                            their base64 content.
  --api-key-env NAME        Read the API key from this environment variable (default ISENT_API_KEY).
  --workspace PROFILE       Use the workspace connected by isent workspace login --profile PROFILE.
  --list-tools              Print the tools these options register, then exit.
  -h, --help                Show this help.
  -v, --version             Show the version.

Groups:
${GROUP_HELP}

Environment:
  ISENT_API_KEY             Your API key (is_live_... or is_test_...).
  ISENT_MCP_ENABLE          Groups to enable, as for --enable (both add up).
  ISENT_BASE_URL            The API base URL (default https://api.isent.dev/v1).
`;

/** Thrown by `fail` to end `main` once the message is written; the process then ends on its own, output flushed. */
class Exit extends Error {}

/** Errors go to stderr: stdout carries only MCP messages. Sets exit code 1 and ends `main`, without process.exit. */
function fail(message: string): never {
  process.stderr.write(`isent-mcp: ${message}\n`);
  process.exitCode = 1;
  throw new Exit(message);
}

async function main(): Promise<void> {
  let values: ReturnType<typeof parse>["values"];
  try {
    values = parse().values;
  } catch (error) {
    fail(`${error instanceof Error ? error.message : String(error)}\n\n${HELP}`);
  }
  if (values.help) {
    process.stderr.write(HELP);
    return;
  }
  if (values.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (values.workspace !== undefined) {
    if (values.enable || values["allowed-file-dirs"] || values["api-key-env"]) {
      fail("--workspace uses hosted workspace tools. API-key groups and local attachment paths are available in API-key mode.");
    }
    await serveWorkspace({
      profile: values.workspace,
      readOnly: values["read-only"] === true,
      allowDestructive: values["allow-destructive"] === true,
      listTools: values["list-tools"] === true,
    });
    return;
  }
  const { groups, unknown } = parseToolGroups([...(values.enable ?? []), process.env.ISENT_MCP_ENABLE ?? ""]);
  if (unknown.length) {
    fail(`unknown tool group ${unknown.map((name) => `"${name}"`).join(", ")}. Groups: ${Object.keys(TOOL_GROUPS).join(", ")}, or all.`);
  }
  const selection = {
    enable: groups,
    readOnly: values["read-only"] === true,
    allowDestructive: values["allow-destructive"] === true,
  };
  if (values["list-tools"]) {
    // Not serving MCP, so stdout is free: one name per line, for piping.
    for (const { tool } of selectTools(TOOLS, selection)) process.stdout.write(`${tool.name}\n`);
    return;
  }

  const keyVariable = values["api-key-env"] ?? "ISENT_API_KEY";
  const apiKey = process.env[keyVariable]?.trim();
  if (!apiKey) fail(`set ${keyVariable} to your isent API key (is_live_... or is_test_...).`);

  const dirs = (values["allowed-file-dirs"] ?? []).flatMap((value) => value.split(",")).flatMap((value) => value.split(delimiter));
  let allowedFileDirs: readonly string[];
  try {
    allowedFileDirs = await resolveAllowedDirs(dirs);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }

  // One factory serves both protocol eras: 2026-07-28 (server/discover) and the 2025 initialize handshake. When
  // stdin ends, the transport closes itself and the process ends on its own once stdout has flushed every response
  // already written: no process.exit, which would drop what a slow client has not read yet.
  serveStdio(() => createIsentMcpServer({ apiKey, ...selection, allowedFileDirs }), {
    onerror: (error) => process.stderr.write(`isent-mcp: ${error.message}\n`),
  });
}

function parse() {
  return parseArgs({
    args: process.argv.slice(2),
    strict: true,
    options: {
      enable: { type: "string", multiple: true },
      "read-only": { type: "boolean" },
      "allow-destructive": { type: "boolean" },
      "allowed-file-dirs": { type: "string", multiple: true },
      "api-key-env": { type: "string" },
      workspace: { type: "string" },
      "list-tools": { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
}

main().catch((error: unknown) => {
  if (error instanceof Exit) return;
  process.stderr.write(`isent-mcp: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  process.exitCode = 1;
});
