import type { GeneratedTool, OperationBinding, ToolDefinition } from "./generate";

/**
 * The groups of tools, and what each one adds. Reads are always on, except received mail and API keys. `send`
 * is on by default; every other group stays off until the connection enables it. Deletes, cancels and secret
 * rotation also need `allowDestructive`, and only appear in a group that is on.
 */
export const TOOL_GROUPS = {
  send: "emails_send, emails_batch and events_send. On by default.",
  emails: "Simulate test email, reschedule or cancel scheduled emails.",
  receiving: "Read incoming messages and attachment metadata with a live full-access key.",
  domains: "Add, change, verify and delete sending domains.",
  contacts: "Change contacts, their topic subscriptions, segments and topics.",
  templates: "Create, change, publish and delete templates.",
  broadcasts: "Create, change, send, cancel and delete broadcasts.",
  webhooks: "Create, change and delete webhook endpoints, replay deliveries and rotate signing secrets.",
  api_keys: "List, create and delete API keys.",
  suppressions: "Add and remove suppressed addresses.",
} as const;

export type ToolGroup = keyof typeof TOOL_GROUPS;

/** The groups that are on without any opt-in. */
export const DEFAULT_TOOL_GROUPS: readonly ToolGroup[] = ["send"];

/** The name that enables every group at once. */
export const ALL_TOOL_GROUPS = "all";

const GROUPS = Object.keys(TOOL_GROUPS) as ToolGroup[];

/**
 * The group of every operation that changes something, and of the reads that are gated anyway. A write that is not
 * listed here (an operation the spec gained since) is in no group and is never registered: a new operation cannot
 * appear on a connection until it is listed here.
 */
const OPERATION_GROUPS: ReadonlyMap<string, ToolGroup> = new Map<string, ToolGroup>([
  ["emails.send", "send"],
  ["emails.batch", "send"],
  ["events.send", "send"],
  ["emails.update", "emails"],
  ["emails.cancel", "emails"],
  ["emails.simulate", "emails"],
  ["receivedEmails.list", "receiving"],
  ["receivedEmails.get", "receiving"],
  ["domains.create", "domains"],
  ["domains.update", "domains"],
  ["domains.verify", "domains"],
  ["domains.delete", "domains"],
  ["contacts.create", "contacts"],
  ["contacts.update", "contacts"],
  ["contacts.delete", "contacts"],
  ["contacts.topics.update", "contacts"],
  ["segments.create", "contacts"],
  ["segments.update", "contacts"],
  ["segments.delete", "contacts"],
  ["segments.contacts.add", "contacts"],
  ["segments.contacts.remove", "contacts"],
  ["topics.create", "contacts"],
  ["topics.update", "contacts"],
  ["topics.delete", "contacts"],
  ["templates.create", "templates"],
  ["templates.update", "templates"],
  ["templates.publish", "templates"],
  ["templates.delete", "templates"],
  ["broadcasts.create", "broadcasts"],
  ["broadcasts.update", "broadcasts"],
  ["broadcasts.send", "broadcasts"],
  ["broadcasts.cancel", "broadcasts"],
  ["broadcasts.delete", "broadcasts"],
  ["webhooks.create", "webhooks"],
  ["webhooks.update", "webhooks"],
  ["webhooks.delete", "webhooks"],
  ["webhooks.rotateSecret", "webhooks"],
  ["webhooks.deliveries.replay", "webhooks"],
  ["webhooks.test", "webhooks"],
  ["apiKeys.list", "api_keys"],
  ["apiKeys.create", "api_keys"],
  ["apiKeys.delete", "api_keys"],
  ["suppressions.create", "suppressions"],
  ["suppressions.delete", "suppressions"],
]);

/** Which tools a server exposes. Both the local and the hosted server apply the same gates. */
export interface ToolSelection {
  /** Groups to turn on besides `send` (keys of `TOOL_GROUPS`, or `"all"`). Unknown names are ignored here. */
  enable?: readonly string[];
  /** Also register deletes, cancels and secret rotation (`destructiveHint: true`) of the groups that are on. */
  allowDestructive?: boolean;
  /** Register only the tools that change nothing (`readOnlyHint: true`). Wins over `enable` and `allowDestructive`. */
  readOnly?: boolean;
}

export const isReadOnly = (tool: ToolDefinition): boolean => tool.annotations.readOnlyHint === true;

/** Gated unless allowed. A missing hint counts as destructive, as in MCP (`destructiveHint` defaults to true). */
export const isDestructive = (tool: ToolDefinition): boolean => !isReadOnly(tool) && tool.annotations.destructiveHint !== false;

/** An operation's group: `"read"` for a read that is always on, `null` for a write that no group lists. */
export function toolGroup(operation: Pick<OperationBinding, "operationId" | "method">): ToolGroup | "read" | null {
  const group = OPERATION_GROUPS.get(operation.operationId);
  if (group) return group;
  if (operation.operationId.startsWith("receivedEmails.")) return null;
  return operation.method === "GET" ? "read" : null;
}

/**
 * Group names as a flag, an environment variable, a query parameter or a header gives them: comma- or
 * space-separated, in any case, with `-` for `_` (`api-keys`); `all` is every group. Returns the known groups, in
 * `TOOL_GROUPS` order, and the names it does not know.
 */
export function parseToolGroups(values: string | readonly string[] | null | undefined): { groups: ToolGroup[]; unknown: string[] } {
  const list = typeof values === "string" ? [values] : (values ?? []);
  const found = new Set<string>();
  const unknown: string[] = [];
  for (const value of list) {
    for (const raw of value.split(/[\s,]+/)) {
      const name = raw.toLowerCase().replace(/-/g, "_");
      if (!name) continue;
      if (name === ALL_TOOL_GROUPS) for (const group of GROUPS) found.add(group);
      else if (Object.hasOwn(TOOL_GROUPS, name)) found.add(name);
      else unknown.push(raw);
    }
  }
  return { groups: GROUPS.filter((group) => found.has(group)), unknown };
}

/** The groups a selection turns on: `send` and the ones in `enable`. */
export function enabledToolGroups(selection: ToolSelection = {}): ToolGroup[] {
  const { groups } = parseToolGroups(selection.enable);
  return GROUPS.filter((group) => DEFAULT_TOOL_GROUPS.includes(group) || groups.includes(group));
}

/** The tools to register for these gates, in the order given. */
export function selectTools(tools: readonly GeneratedTool[], selection: ToolSelection = {}): GeneratedTool[] {
  const enabled = new Set<string>(enabledToolGroups(selection));
  return tools.filter(({ tool, operation }) => {
    const group = toolGroup(operation);
    if (group === null || (group !== "read" && !enabled.has(group))) return false;
    if (isReadOnly(tool)) return true;
    if (selection.readOnly) return false;
    return selection.allowDestructive === true || !isDestructive(tool);
  });
}
