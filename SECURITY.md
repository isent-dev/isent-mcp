# Security policy

## Reporting a vulnerability

Report vulnerabilities privately through a
[GitHub security advisory](https://github.com/isent-dev/isent-mcp/security/advisories/new) (the **Report a
vulnerability** button on the Security tab). Never open a public issue, pull request or discussion about a
vulnerability.

Include what you can: the package and version, the runtime, a description of the issue and its impact, and steps or
code to reproduce it. Never include a real API key or webhook signing secret; revoke any you may have exposed.

We acknowledge reports within 3 business days, keep you updated while we work on a fix, and credit you in the
advisory unless you prefer otherwise. Please give us a reasonable time to release a fix before any disclosure.

Vulnerabilities in the isent API or dashboard itself (rather than in these SDKs) are welcome through the same form;
we route them.

## What the SDKs do for you

- **Webhook verification.** Every SDK verifies webhooks as [Standard Webhooks](https://www.standardwebhooks.com):
  HMAC-SHA256 with your endpoint's `whsec_` secret, a constant-time comparison, and a 5-minute tolerance on
  `webhook-timestamp` against replays. Verify the raw body, before parsing it, and reject what fails. The shared
  vectors in `tests/contract/webhook-vectors.json` are what every SDK must accept or reject. A report that an SDK
  accepts a request those rules reject is in scope.
- **Secrets stay out of string forms.** The SDKs keep the API key, a new API key's token and a webhook signing secret
  out of their string and debug representations (`toString`, `inspect`, `Debug`, `repr`, `%v`, `var_dump`). The
  accessor still returns the real value, and in most SDKs so does JSON serialization, on purpose (TypeScript's
  `toJSON()` also redacts secrets unless you spread into a plain object first): you store a new key by reading its
  field or serializing it. So log the object, never its JSON. The CLI keeps keys in the OS keychain and never prints a
  stored key. The intentional exceptions are `isent keys create`, `isent webhooks create`,
  `isent webhooks rotate`, and `isent webhooks listen` (when it generates a fresh local signing secret because
  `--secret` was not supplied; a caller-supplied `--secret` is never reprinted), which print a newly issued key token
  or signing secret once so you can save it; keep that output out of logs. A secret that leaks through any other form
  is in scope.
- **Keys.** Keep API keys on the server, prefer a sending-only key where it is enough, and revoke a key you may have
  exposed in the dashboard or with `isent keys delete`.

## Supported versions

Security fixes go to the latest minor version of each package.

## Scope

In scope: every package in this repository (the nine SDKs, `isent-cli` and its binaries, `isent-mcp` and the tool
generator the hosted MCP server uses) and its release automation.
Out of scope: vulnerabilities in dependencies with no impact on these packages, and reports that need a compromised
machine or a leaked API key to begin with.
