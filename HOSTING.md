# Hosting the isent MCP tools

The app serves the hosted MCP endpoint, `https://isent.dev/mcp` (Streamable HTTP). It must expose the same tools as
the local `isent-mcp` server. To make that possible, the tool generator is a separate module with no dependencies:
`src/tools/`, published as `isent-mcp/tools`. The app vendors it (copies the three files, or depends on
`isent-mcp` and imports `isent-mcp/tools`). It then generates the tools from the same OpenAPI document.

## The module

`src/tools/` is three files: `generate.ts`, `select.ts` and `index.ts`.

- They import nothing outside the folder.
- They use no Node, Bun or browser API: no `process`, `Buffer`, `fetch` or `fs`.
- The test `the vendorable module` in `test/tools.test.ts` checks both.

They run on any JavaScript runtime: a Next.js route handler, a Worker, or Node.

```ts
import { buildRequest, generateTools, selectTools, ToolInputError, type GeneratedTool } from "isent-mcp/tools";
import spec from "./isent.openapi.json";

const TOOLS: GeneratedTool[] = generateTools(spec); // once, at build or start-up
```

### `generateTools(document): GeneratedTool[]`

The generator creates one tool per JSON operation, sorted by name. It omits binary downloads because MCP cannot apply text redaction to them.
It throws on a remote or circular `$ref`, a path parameter that is not declared, a missing operationId, or two
operations that map to one name.

Each `GeneratedTool` is `{ tool, operation }`.

**`tool`** is the MCP `Tool` (2026-07-28), ready for `tools/list`:

| Field | Value |
| --- | --- |
| `name` | The operationId in snake case: `emails.send` → `emails_send`, `webhooks.rotateSecret` → `webhooks_rotate_secret`. |
| `title` | The operation's summary. |
| `description` | The summary and description, then the body's description, then hints on paging (`after`), idempotency (`idempotency_key`) and the key needed. |
| `inputSchema` | JSON Schema 2020-12 with `type: "object"` and `additionalProperties: false`. It merges the path, query and body parameters, plus `idempotency_key` where the operation takes `Idempotency-Key`. `$ref`s are resolved inline. Keywords outside JSON Schema (`discriminator`, `example`, `x-*`, and any `format` JSON Schema does not define) are removed. A body's root `anyOf`/`oneOf`, if a spec has one, stays at the root, as presence-only branches (the current spec has none: which `emails_send` fields go together is in its description, and the API checks it). An array body becomes one argument named after the resource (`emails`, `topics`). |
| `outputSchema` | The schema of the first 2xx JSON response, when there is one. |
| `annotations` | See below. |

**`annotations`** take these values:

| Hint | Value |
| --- | --- |
| `readOnlyHint` | `true` for GET; `false` for every other method. |
| `destructiveHint` | `true` for DELETE, `*.cancel` and `webhooks.rotateSecret`. It is `false` on every other write, set explicitly because MCP's default is `true`. It is absent on reads. |
| `idempotentHint` | Absent on reads. `true` on DELETE, PATCH, `*.cancel`, `*.verify`, `*.add` and `suppressions.create`. Sends and creates are `false`. |
| `openWorldHint` | Always `true`. |
| `title` | The tool's title. |

**`operation`** (`OperationBinding`) tells you how to turn arguments into a request:

| Field | Meaning |
| --- | --- |
| `method`, `path` | For example `POST` and `/emails/{id}/cancel`. |
| `pathParams`, `queryParams` | The arguments that fill the path and the query. |
| `body` | `{ kind: "object", properties, required }` (these top-level arguments form the body), `{ kind: "array", argument }`, or `null`. |
| `idempotent` | The operation takes `Idempotency-Key`. |
| `key` | `"full"` (needs a full_access key) or `"sending"` (any key). |
| `paginated` | The operation lists one page. |

### `selectTools(tools, { enable?, readOnly?, allowDestructive? }): GeneratedTool[]`

These are the gates, and both servers apply them the same way. Each operation is in a group (`toolGroup(operation)`,
the list in `TOOL_GROUPS`):

- Reads are selected by default except `api_keys_list` and `received_emails_*`. The standalone server uses the opt-in `receiving` group for inbound list and get. Hosted servers with dedicated OAuth receiving tools should filter out generated `receivedEmails.*` operations before registration.
- `send` (`emails_send`, `emails_batch`, `events_send`) is on by default. The sandbox tool `emails_simulate` requires `emails` and a test key without a domain restriction.
- Every other write is in an opt-in group: `emails`, `domains`, `contacts`, `templates`, `broadcasts`, `webhooks`,
  `api_keys`, `suppressions`. `enable` turns groups on (`"all"` turns on every group).
- A write that no group lists, such as an operation the spec gained since, is never selected. Put it in a group in
  `select.ts` first.
- `allowDestructive` adds the destructive tools of the groups that are on. On its own it adds nothing.
- `readOnly` keeps only the reads, and wins over `enable` and `allowDestructive`.
- A tool without `destructiveHint: false` counts as destructive.

`parseToolGroups(values)` reads group names from a flag, a variable, a query parameter or a header (comma- or
space-separated, any case, `-` for `_`) and returns `{ groups, unknown }`, so a server can refuse a name it does not
know. `isReadOnly(tool)`, `isDestructive(tool)`, `enabledToolGroups(selection)` and `DEFAULT_TOOL_GROUPS` are
exported too.

### `buildRequest(operation, args): BuiltRequest`

This turns validated arguments into `{ method, path, query?, body?, idempotent, idempotencyKey? }`. The result is in
the API's own JSON (snake_case), and `path` is relative to `/v1`:

- Path parameters are percent-encoded, including `/`. `@` and `+` stay as they are.
- An empty path parameter, `.` or `..` throws `ToolInputError`, so an argument cannot walk the URL to another
  endpoint.
- The query takes the scalar query arguments.
- The body takes the body arguments. A required body with no arguments is sent as `{}`.
- `idempotencyKey` is set from `idempotency_key`.

Validate the arguments against `inputSchema` before calling it. The SDK's `fromJsonSchema` does this when you
register the tool. Send the request with the SDK's raw call:

```ts
const { data, error } = await isent.request({ method, path, query, body, idempotent }, { idempotencyKey, signal });
```

`Isent#request` sends the body and query as given (no case conversion) and returns the API's JSON as is, which is
what `outputSchema` describes. It keeps the SDK's retries, timeouts, idempotency keys and error parsing. Pass the data
through `shapeResult` and return
`{ content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result }`. On `error`, return
`isError: true` with `` `${error.name} (${error.statusCode}): ${error.message} Request id: ${error.requestId}.` ``
`src/server.ts` is the reference implementation, minus the file attachments.

### `shapeResult(operation, data): unknown`

This is what a tool returns instead of the API's raw answer. It keeps the shape and the types, so the result still
matches `outputSchema`:

- An API key's `token` and a webhook's `signing_secret`, and any `is_live_`/`is_test_` key or `whsec_` secret in
  text, become `REDACTED` (`[redacted]`), except in the results of `api_keys_create`, `webhooks_create` and
  `webhooks_rotate_secret`, the calls that make them.
- Text from outside the team is wrapped in `UNTRUSTED_OPEN`…`UNTRUSTED_CLOSE` (`<untrusted>`…`</untrusted>`): an
  email's `from`, `to`, `cc`, `bcc`, `reply_to`, `subject`, `html`, `text`, `error`, attachment `filename` and
  `contentType`, and event `data`; a contact's `first_name`, `last_name` and `properties`; a suppression's `detail`;
  a webhook delivery's `payload` and `response_body`. Under those paths a map key that is not a short identifier
  (`^[A-Za-z_][A-Za-z0-9_-]{0,31}$`) is labelled too. Resources are found by their `object` field, at any depth. A
  label inside the text is defused, matched after folding (NFKD, lower case, invisible characters removed, lookalike
  brackets and letters, HTML entities, percent and `\u` escapes, attributes): it reads `‹untrusted›` or
  `‹/untrusted›`. Ids, a contact's and a suppression's `email`, statuses and times stay as they are.

The description of every tool whose output can carry such text says so.

## What the hosted endpoint must do

- **Transport.** Use Streamable HTTP as of MCP 2026-07-28:
  - Accept POST only. GET and DELETE answer 405, and there are no sessions.
  - Validate `Origin` on every request, and answer 403 when it is not allowed.
  - Check that the `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers match the body. A mismatch is error
    -32020 (HeaderMismatch).
  - `createMcpHandler(() => server)` from `@modelcontextprotocol/server` does the era routing, and keeps a stateless
    fallback for 2025-era clients. It does no Origin or Host validation and no auth, so put
    `originValidationResponse` and your auth in front of `handler.fetch(request)`.
- **Auth.** The client sends `Authorization: Bearer <isent API key>`. Resolve the key to its team before you build
  the server for the request: answer 401 with `WWW-Authenticate` when it is missing or wrong. Then call the API with
  that key and nothing broader. The audience is the isent API itself, so this is not token passthrough to a third
  party. If OAuth is added later, the tokens it issues are for `https://isent.dev/mcp` and must be exchanged, never
  forwarded. Never log the key.
- **Gates.** Apply `selectTools` for each request:
  - Groups stay off unless the connection enables them, for example with `?enable=webhooks,api_keys` on the
    endpoint URL or an `Isent-Mcp-Enable` header. Refuse a name `parseToolGroups` does not know.
  - Destructive tools stay off unless the connection asks for them, for example with `?allow_destructive=1`.
  - `?read_only=1` gives only the reads.
  - A sending-only key should get only `key: "sending"` tools, plus whatever reads you choose to allow. Filter on
    `operation.key`.
- **Results.** Return `shapeResult(operation, data)`, never the raw answer.
- **No files.** The hosted server has no file system. Do not add the local `path` attachment extension: attachments
  carry base64 `content`, and the API's 3 MB limit applies.
- **Limits.** Rate-limit per key as the API does, and cap the request body size.
  `createMcpHandler(..., { maxRequestBodySize })` and `DEFAULT_MAX_REQUEST_BODY_SIZE` cover the body.

## Keeping the two servers in step

Generate from the same `openapi/isent.openapi.json` in the app's build. The snapshot test in `test/tools.test.ts`
records every tool's name, operation, arguments and annotations. When the spec changes, update the snapshot here
(`bunx vitest -u`), and the hosted list changes with it on the next app build.
