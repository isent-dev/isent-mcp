#!/usr/bin/env node
import { execFileSync } from "node:child_process";
// Checks a release workflow runs before it builds or publishes anything:
//
//   node scripts/release/guard.mjs version <semver|pep440|rubygems> <value>
//     Fails unless <value> is a strict release version of that form (lib.mjs, VERSION_PATTERNS).
//   node scripts/release/guard.mjs on-main <sha>
//     Fails unless the commit is reachable from main (GitHub's compare API; GITHUB_REPOSITORY and GITHUB_TOKEN or
//     GH_TOKEN). A tag pushed on a commit that never landed on main is refused.
//   node scripts/release/guard.mjs release-tag <component> <ref> <sha>
//     For a manual re-publish of an SDK (release.yml): <ref> must be the component's release tag, its version a strict
//     release version that equals the component's version in .release-please-manifest.json at that commit, and <sha>
//     on main. Prints the version.
//   node scripts/release/guard.mjs manifest-version <component> <version>
//     Fails unless <version> is a strict release version that equals the component's version in
//     .release-please-manifest.json of the checked-out commit.
//   node scripts/release/guard.mjs cli-tag <version> <ref> <sha>
//     For release-cli.yml: <version> a strict SemVer version, <ref> the tag v<version>, <sha> on main, the
//     version package.json has at <sha>, and <sha> the commit npm's v<version> was built from
//     (its provenance, registry.mjs npmSource). The binaries and the formula then come from the same code as npm's.
//     Needs the history (fetch-depth: 0) and npm.
//
// These checks run from the commit being released, so they catch mistakes and tags on unmerged commits; a person who
// can push tags can also change a tagged commit's workflow. Protected tags and required reviewers on the `release`
// environment are what stop that.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertVersion, COMPONENTS, isOnBranch } from "./lib.mjs";
import { npmSource } from "./registry.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const github = () => ({ repo: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN || process.env.GH_TOKEN });

export const assertOnMain = async (sha, options = github()) => {
  if (!(await isOnBranch(sha, options))) {
    throw new Error(`${sha} is not on main: release only commits that were merged to main (tag a commit of main)`);
  }
};

// The version of a component's release tag, checked against the manifest at the same commit.
export const releaseTagVersion = (component, ref, manifest) => {
  const spec = COMPONENTS[component];
  if (!spec) throw new Error(`unknown component ${JSON.stringify(component)}`);
  const prefix = `refs/tags/${spec.tagPrefix}`;
  if (typeof ref !== "string" || !ref.startsWith(prefix)) {
    throw new Error(`run this on a ${spec.tagPrefix}X.Y.Z tag to publish ${component} (it runs on ${ref})`);
  }
  return manifestVersion(component, ref.slice(prefix.length), manifest, `the tag ${ref.slice("refs/tags/".length)}`);
};

// A version to release for a component: its strict form, and the component's version in the manifest of the same commit.
export const manifestVersion = (component, value, manifest, what = "the version") => {
  const spec = COMPONENTS[component];
  if (!spec) throw new Error(`unknown component ${JSON.stringify(component)}`);
  const version = assertVersion(value, spec.kind, `${what} has a version that`);
  const expected = manifest[spec.path];
  if (version !== expected) {
    throw new Error(`${what} says ${version} but .release-please-manifest.json at that commit says ${spec.path} is ${expected}`);
  }
  return version;
};

export const cliTagVersion = (version, ref) => {
  assertVersion(version, "semver", "the isent-cli version");
  if (ref !== `refs/tags/v${version}`) throw new Error(`run this workflow on the tag v${version} (it runs on ${ref})`);
  return version;
};

// The tag's commit is the release of that version: package.json says so at that commit, and npm's
// v<version> was built from it. `packageVersion(sha)` reads the version at a commit; `source(version)` gives the
// commit npm's provenance leads to.
export const assertCliSource = async (version, sha, { packageVersion, source }) => {
  const atTag = packageVersion(sha);
  if (atTag !== version) throw new Error(`package.json at ${sha} is ${atTag}, not ${version}: the tag v${version} is on the wrong commit`);
  const built = await source(version);
  if (built !== sha) {
    throw new Error(
      `npm's v${version} was built from ${built}, but the tag v${version} is at ${sha}: build the binaries from the commit npm published`,
    );
  }
};

const main = async ([command, ...args]) => {
  switch (command) {
    case "version": {
      const [kind, value] = args;
      assertVersion(value, kind);
      console.log(`${value}: a valid ${kind} release version`);
      return;
    }
    case "on-main": {
      await assertOnMain(args[0]);
      console.log(`${args[0]} is on main`);
      return;
    }
    case "release-tag": {
      const [component, ref, sha, flag, manifestArg] = args;
      await assertOnMain(sha);
      const manifestPath = flag === "--manifest" && manifestArg ? resolve(manifestArg) : join(root, ".release-please-manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      const version = releaseTagVersion(component, ref, manifest);
      console.log(`Publishing ${component} ${version} from ${ref.slice("refs/tags/".length)} (${sha}, on main)`);
      return;
    }
    case "manifest-version": {
      const [component, value, flag, manifestArg] = args;
      const manifestPath = flag === "--manifest" && manifestArg ? resolve(manifestArg) : join(root, ".release-please-manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      const version = manifestVersion(component, value, manifest);
      console.log(`${component} ${version}: the version in .release-please-manifest.json`);
      return;
    }
    case "cli-tag": {
      const [version, ref, sha] = args;
      cliTagVersion(version, ref);
      await assertOnMain(sha);
      const git = (...a) => execFileSync("git", a, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
      await assertCliSource(version, sha, {
        packageVersion: (commit) => JSON.parse(git("show", `${commit}:package.json`)).version,
        source: async (v) => (await npmSource("isent-cli", v, { git })).source,
      });
      console.log(`isent-cli ${version} from ${sha} (on main, the version in package.json, npm's source)`);
      return;
    }
    default:
      throw new Error(`usage: guard.mjs version|on-main|release-tag|manifest-version|cli-tag ... (got ${JSON.stringify(command)})`);
  }
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.log(`::error title=Release refused::${String(error.message).replace(/\r?\n/g, " ")}`);
    process.exit(1);
  });
}
