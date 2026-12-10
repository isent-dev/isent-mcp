// Shared helpers for the release scripts (guard.mjs, registry.mjs, publish-npm.mjs, check-config.mjs). Node 18+, no
// dependencies, so a release job can run them right after checking out the release commit.
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";

export const REPOSITORY = "isent-dev/isent-mcp";
export const USER_AGENT = `isent-mcp-release (https://github.com/${REPOSITORY})`;

// Release versions, one strict form per registry family. No build metadata (`+...`), no leading `v`, no spaces or
// shell characters: a version is used in tags, URLs, file names and sed expressions.
const core = String.raw`(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)`;
const identifier = String.raw`(0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)`;
export const VERSION_PATTERNS = {
  // SemVer 2.0.0 (https://semver.org) without build metadata: npm, Go, Maven, NuGet, Packagist, crates.io, Hex.
  semver: new RegExp(String.raw`^${core}(-${identifier}(\.${identifier})*)?$`),
  // PEP 440 in the canonical form release-please writes: 1.2.3, 1.2.3rc1, 1.2.3.post1, 1.2.3.dev0.
  pep440: new RegExp(String.raw`^${core}((a|b|rc)(0|[1-9]\d*))?(\.post(0|[1-9]\d*))?(\.dev(0|[1-9]\d*))?$`),
  // RubyGems: 1.2.3, or a prerelease that starts with a letter after a dot (1.2.3.pre, 1.2.3.rc.1).
  rubygems: new RegExp(String.raw`^${core}(\.[A-Za-z][0-9A-Za-z]*(\.[0-9A-Za-z]+)*)?$`),
};

export const isVersion = (value, kind = "semver") => {
  const pattern = VERSION_PATTERNS[kind];
  if (!pattern) throw new Error(`unknown version kind ${kind}`);
  return typeof value === "string" && value.length <= 64 && pattern.test(value);
};

export const assertVersion = (value, kind = "semver", what = "version") => {
  if (!isVersion(value, kind)) throw new Error(`${what} ${JSON.stringify(value)} is not a valid ${kind} release version`);
  return value;
};

// The SDK components of release-please-config.json: their tag prefix and version form.
export const COMPONENTS = {
  mcp: { path: ".", tagPrefix: "v", kind: "semver" },
};

// A 40- or 64-character commit id.
export const isSha = (value) => typeof value === "string" && /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(value);

// Whether `sha` is reachable from `branch` (main) of the repository: GitHub's compare of sha...branch reports how many
// commits of `sha` the branch lacks (`behind_by`); 0 means the branch contains it.
export const isOnBranch = async (sha, { repo, token, branch = "main", fetchImpl = fetch } = {}) => {
  if (!isSha(sha)) throw new Error(`not a commit id: ${JSON.stringify(sha)}`);
  if (!repo || !token) throw new Error("GITHUB_REPOSITORY and GITHUB_TOKEN (or GH_TOKEN) are needed to compare with main");
  const response = await fetchImpl(`https://api.github.com/repos/${repo}/compare/${sha}...${encodeURIComponent(branch)}`, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
      "user-agent": USER_AGENT,
    },
  });
  if (response.status === 404) return false; // the commit is not in this repository
  if (!response.ok) throw new Error(`GitHub compare ${sha}...${branch}: ${response.status}`);
  const body = await response.json();
  return body.behind_by === 0 && (body.status === "ahead" || body.status === "identical");
};

// GET with the release user agent. Returns { status, body } (body parsed as JSON when `json`), throws on network
// errors after a few attempts, never on an HTTP status.
export const get = async (url, { json = true, headers = {}, fetchImpl = fetch, attempts = 3 } = {}) => {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetchImpl(url, { headers: { "user-agent": USER_AGENT, ...headers } });
      if (response.status >= 500 && attempt < attempts) {
        lastError = new Error(`${url}: ${response.status}`);
      } else {
        const body = response.ok ? (json ? await response.json() : Buffer.from(await response.arrayBuffer())) : null;
        return { status: response.status, body };
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, attempt * 500));
  }
  throw lastError;
};

export const sha256File = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

// Appends `name=value` to GITHUB_OUTPUT (in Actions) and prints it.
export const setOutput = (name, value) => {
  console.log(`${name}=${value}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
};

// GitHub Actions annotations: one line, no newlines (they would end the command).
const oneLine = (text) => String(text).replace(/\r?\n/g, " ");
export const annotate = (level, title, message) => console.log(`::${level} title=${oneLine(title)}::${oneLine(message)}`);
