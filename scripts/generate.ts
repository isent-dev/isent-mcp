// Generates src/generated/tools.json from openapi/isent.openapi.json (run by build, test and typecheck).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { generateTools, type OpenApiDocument } from "../src/tools/generate";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const spec = JSON.parse(readFileSync(join(root, "openapi/isent.openapi.json"), "utf8")) as OpenApiDocument & {
  info?: { version?: string };
};
const tools = generateTools(spec);
mkdirSync(join(root, "src/generated"), { recursive: true });
writeFileSync(join(root, "src/generated/tools.json"), `${JSON.stringify({ apiVersion: spec.info?.version ?? null, tools }, null, 2)}\n`);
console.log(`isent-mcp: ${tools.length} tools generated from the OpenAPI document`);
