// Writes an OpenAPI document in the committed format: JSON.stringify(doc, null, 2) plus a newline, keeping the key
// order the app serves (it is already stable), so a sync only shows real changes.
//   node scripts/format-openapi.mjs <downloaded.json> [openapi/isent.openapi.json]
import { readFileSync, writeFileSync } from "node:fs";

const [input, output = "openapi/isent.openapi.json"] = process.argv.slice(2);
if (!input) {
  console.error("usage: node scripts/format-openapi.mjs <downloaded.json> [output]");
  process.exit(2);
}
const doc = JSON.parse(readFileSync(input, "utf8"));
if (typeof doc.openapi !== "string" || !doc.paths || !doc.components || !doc.webhooks) {
  console.error(`${input} is not the isent SDK OpenAPI document.`);
  process.exit(1);
}
writeFileSync(output, `${JSON.stringify(doc, null, 2)}\n`);
console.log(`${output}: OpenAPI ${doc.openapi}, ${Object.keys(doc.paths).length} paths, ${Object.keys(doc.webhooks).length} webhooks`);
