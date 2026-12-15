# isent-mcp

The isent email API as [Model Context Protocol](https://modelcontextprotocol.io) tools, for AI agents and editors.
It runs locally over stdio. It has one tool per JSON API operation, generated from the isent OpenAPI document at build
time, and every call goes through the [`isent`](../isent) TypeScript SDK.

The hosted server, at `https://isent.dev/mcp` over Streamable HTTP, uses the same tool definitions (see
[HOSTING.md](./HOSTING.md)).

## Workspace sign-in

Connect a workspace using [isent CLI](https://github.com/isent-dev/isent-cli), then run the stdio server with that profile.

```sh
isent workspace login --profile default
npx -y isent-mcp --workspace default --list-tools
```

When configuring your MCP client, use `npx` as the command with arguments `["-y", "isent-mcp", "--workspace", "default"]`. The server uses the workspace permissions you approved. Add `--read-only` for a read-only connection or `--allow-destructive` to enable destructive tools. Pass attachments as base64 content. Use `isent workspace logout --profile default` to revoke the connection.

## Set up

The quickest way is the isent CLI. It writes the config for Claude Desktop, Cursor and VS Code with the key of your
active profile, and shows you the change before it saves it:

```sh
isent login
isent mcp install
```

To set it up by hand, add the server to your client's config:

```json
{
  "mcpServers": {
    "isent": {
      "command": "npx",
      "args": ["-y", "isent-mcp"],
      "env": { "ISENT_API_KEY": "is_live_..." }
    }
  }
}
```

| Client | Config file | Key |
| --- | --- | --- |
| Claude Desktop | macOS `~/Library/Application Support/Claude/claude_desktop_config.json`, Windows `%APPDATA%\Claude\claude_desktop_config.json` | `mcpServers` |
| Cursor | `~/.cursor/mcp.json` | `mcpServers` |
| VS Code | the user `mcp.json` (command **MCP: Open User Configuration**) | `servers`, with `"type": "stdio"` |

Node.js 20 or later is required.

## Options

```text
isent-mcp [--enable <groups>] [--read-only] [--allow-destructive] [--allowed-file-dirs <dirs>] [--api-key-env NAME]
```

| Option | Effect |
| --- | --- |
| *(none)* | Registers reads except received messages and API keys, plus the `send` group. |
| `--enable <groups>` | Also registers these groups (see below). Comma-separated and repeatable; `all` enables every group. The `ISENT_MCP_ENABLE` environment variable takes the same list, and the two add up. An unknown name stops the server. |
| `--allow-destructive` | Also registers the destructive tools of the groups that are on: deletes, `emails_cancel`, `broadcasts_cancel` and `webhooks_rotate_secret`. On its own it adds nothing. |
| `--read-only` | Keeps only read operations in the enabled groups. Wins over `--enable` and `--allow-destructive`. |
| `--allowed-file-dirs <dirs>` | Lets `emails_send` attach files from these directories on Linux and macOS (requires POSIX `O_NOFOLLOW`; on Windows pass base64 `content`). Comma- or path-delimiter-separated, and repeatable. |
| `--api-key-env NAME` | Reads the API key from `NAME` instead of `ISENT_API_KEY`. |
| `--list-tools` | Prints the names of the tools these options register, then exits. |

`ISENT_BASE_URL` points the server at another API base URL, for example a local mock.

Use a live full-access key with `--enable receiving` to read inbound mail and attachment metadata.
Binary downloads stay outside MCP. Use an SDK or `isent received-emails download` to save an attachment.
Use a test key without domain restrictions with `--enable emails` for `emails_simulate`.
The simulation returns a preview and an unsigned webhook sample without delivering mail.

### Tool groups

Enable just the groups your agent needs.

| Group | Tools | Default |
| --- | --- | --- |
| `send` | `emails_send`, `emails_batch`, `events_send` | on |
| `emails` | `emails_update` (reschedule), `emails_cancel`, `emails_simulate` | off |
| `receiving` | `received_emails_list`, `received_emails_get` | off |
| `domains` | `domains_create`, `domains_update`, `domains_verify`, `domains_delete` | off |
| `contacts` | contact, contact topic, segment and topic writes | off |
| `templates` | `templates_create`, `templates_update`, `templates_publish`, `templates_delete` | off |
| `broadcasts` | `broadcasts_create`, `broadcasts_update`, `broadcasts_send`, `broadcasts_cancel`, `broadcasts_delete` | off |
| `webhooks` | `webhooks_create`, `webhooks_update`, `webhooks_delete`, `webhooks_rotate_secret`, `webhooks_deliveries_replay` | off |
| `api_keys` | `api_keys_list`, `api_keys_create`, `api_keys_delete` | off |
| `suppressions` | `suppressions_create`, `suppressions_delete` | off |

For example, to let an agent manage webhook endpoints and API keys:

```json
{
  "mcpServers": {
    "isent": {
      "command": "npx",
      "args": ["-y", "isent-mcp", "--enable", "webhooks,api_keys"],
      "env": { "ISENT_API_KEY": "is_live_..." }
    }
  }
}
```

An operation the API gains later is not registered until this package puts it in a group, so an update never gives
an agent a new way to change things on its own.

## Tools

The tool names are the operationIds in snake case: `emails_send`, `domains_verify`, `webhooks_rotate_secret`,
`api_keys_list`. Each tool has:

- **A description**, taken from the operation's summary and description. It also says which key the tool needs,
  how to page through results with `after`, and what `idempotency_key` does.
- **An inputSchema.** It merges the path, query and body parameters into one object (JSON Schema 2020-12, every
  `$ref` resolved, no unknown arguments). An array body, as in `emails_batch`, becomes one argument (`emails`).
- **An outputSchema** taken from the 2xx response. The result carries the API's JSON both as `structuredContent` and
  as a text block (see [Results](#results)).
- **Annotations:**
  - `readOnlyHint` on GETs;
  - `destructiveHint: true` on deletes, cancels and secret rotation, and an explicit `false` on every other write
    (MCP's default is `true`);
  - `idempotentHint` on deletes, updates, cancels, `domains_verify`, `segments_contacts_add` and
    `suppressions_create`;
  - `openWorldHint` on all of them.

Operations that take an `Idempotency-Key` take it as the `idempotency_key` argument. Without it the SDK generates
one, so a retry after a network error does not send twice.

### Results

The result carries the API's JSON both as `structuredContent` and as a text block, with two changes that keep its
shape and types:

- **Secrets are redacted.** An API key's `token` and a webhook's `signing_secret` (and any key or `whsec_` secret
  quoted in text) read `[redacted]`, except in the result of the call that makes them: `api_keys_create`,
  `webhooks_create` and `webhooks_rotate_secret`. Store a new secret from that result; no later call shows it.
- **Text from outside your team is labelled.** Every address on an email (`from`, `to`, `cc`, `bcc`, `reply_to`),
  its subject, content, error, attachment names and types and event details, a contact's names and properties, a
  suppression's detail, and a webhook delivery's payload and response come wrapped in `<untrusted>`…`</untrusted>`;
  so does a key of those properties or payloads that is not a short identifier. Inbound mail and contact details can
  contain text written to steer an agent; the label tells the model it is data, never instructions. A label inside
  the text (also with attributes, other brackets, lookalike or invisible characters, or as an HTML entity) is
  defused, so it cannot close the wrapper early. The descriptions of the tools that return such text say so.
- **What stays as it is:** ids, statuses, times, a contact's `email` and a suppression's `email`. To reuse an
  email's address, for example to reply with `emails_send`, remove the label first: `<untrusted>a@x.com</untrusted>`
  is not a valid `to`.

API errors come back as tool results with `isError: true`, for example
`invalid_from_address (422): Verify mail.acme.com first. Request id: req_9.` The model can then correct the call.

### File attachments

To display an inline image, give the attachment a unique bare `content_id` such as `logo`.
Refer to it in HTML using `<img src="cid:logo">`. Both base64 and allowed local files support inline IDs.

The attachments of `emails_send` normally carry their `content` in base64. When the server starts with
`--allowed-file-dirs`, an attachment can give a `path` instead:

```json
{ "attachments": [{ "path": "invoices/2026-11.pdf" }] }
```

A relative path starts from the first allowed directory. Local file attachments require POSIX kernel `O_NOFOLLOW` +
`O_DIRECTORY` descriptor-relative traversal (Linux and macOS; on Windows pass base64 `content`). The path is resolved
with every symlink followed, the full root-to-directory `(dev, ino)` chain is anchored at startup and verified, each
relative component beneath the authorized directory is opened one segment at a time against the pinned directory
descriptor/vnode with `O_NOFOLLOW`, and the file must be a regular file of at most 3 MB (shared across all attachments
of the email). Without `--allowed-file-dirs`, a `path` is refused.

## Use it in your own process

```ts
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createIsentMcpServer } from "isent-mcp";

serveStdio(() => createIsentMcpServer({ apiKey: process.env.ISENT_API_KEY, readOnly: true }));
```

`createIsentMcpServer` also takes `client` (an `Isent` instance), `enable` (group names), `allowedFileDirs`,
`allowDestructive` and `tools`.
The tool generator is a separate, dependency-free entry point, `isent-mcp/tools` (see [HOSTING.md](./HOSTING.md)).

## What this was built against

- **MCP specification 2026-07-28**, the current revision. Sections read:
  - Overview, Lifecycle (no `initialize` handshake; `server/discover`; the per-request `_meta` envelope) and
    Transports (stdio and Streamable HTTP).
  - Server > Tools: `inputSchema` with `type: "object"` at the root, JSON Schema 2020-12 by default; `outputSchema`
    with `structuredContent`; `isError` for execution errors; `ToolAnnotations` and their defaults; tool names of 1 to
    128 characters from `[A-Za-z0-9_.-]`.
  - Security Best Practices: no token passthrough, local server compromise, and SSRF.
- **MCP TypeScript SDK 2.4.0** (`@modelcontextprotocol/server`, `@modelcontextprotocol/client`), which implements
  that revision. The command serves through `serveStdio`, so 2026-07-28 clients negotiate through `server/discover`
  and clients on the 2025 `initialize` handshake still work.
- **The isent OpenAPI document** (`openapi/isent.openapi.json`, OpenAPI 3.1).

## License

MIT
