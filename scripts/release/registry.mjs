#!/usr/bin/env node
// "Is this version already on the registry, and is it ours?" for the release jobs. A version that is already there only
// counts as released when it can be shown to come from this repository; otherwise the job fails and asks a person to
// look, instead of reporting success over someone else's upload.
//
//   node scripts/release/registry.mjs pypi     --version V --dist DIR
//   node scripts/release/registry.mjs crates   --version V --crate FILE
//   node scripts/release/registry.mjs rubygems --version V --gem FILE [--owner HANDLE]
//   node scripts/release/registry.mjs hex      --version V --tarball FILE
//   node scripts/release/registry.mjs maven    --version V                  (SIGNING_KEY: the armored signing key)
//   node scripts/release/registry.mjs nuget    --version V --dir DIR [--owner USER]
//   node scripts/release/registry.mjs jsr      --version V
//   node scripts/release/registry.mjs packagist --version V [--wait S]      (php-split.yml, before it tags; after, with
//                                                                           --wait, until Packagist lists it)
//   node scripts/release/registry.mjs npm      --version V --name NAME --dir packages/<dir>   (release-js.yml, JSR)
//
// Each prints and writes to GITHUB_OUTPUT `published=true` when everything this release uploads is already there and
// verified (the job then skips the upload), `published=false` when something is missing (the job uploads; anything
// already there was verified first), and exits 1 when the registry has the version but it cannot be verified.
//
// How each registry is verified:
// - PyPI: every file of the version carries a PEP 740 attestation whose trusted publisher is this repository's
//   release.yml (PyPI's integrity API).
// - crates.io: the version's checksum equals the crate packed from the release commit (`cargo package` is reproducible),
//   or (when no crate path is passed) was published by trusted publishing from this repository at the release commit.
// - RubyGems: the gem's SHA-256 equals the gem built from the release commit (`gem build` is reproducible since
//   RubyGems 3.6); an owner mismatch or SHA-256 mismatch fails the job.
// - Hex: the release's checksum equals the tarball built from the release commit (`mix hex.build`). Its docs are
//   checked too (`has_docs`): output `docs=false` means only the docs are left to upload.
// - Maven Central: the .pom and .jar signatures (.asc) verify with this repository's signing key.
// - NuGet: nuget.org packages are re-signed by the registry, so no checksum can match; each package ID must be owned by
//   --owner (the NUGET_USER variable).
// - JSR: the package is linked to this repository (only a scope admin can link it).
// - Packagist: nothing is uploaded (Packagist reads tags from isent-dev/isent-php), so the check is that every version
//   Packagist serves for `isent/isent` comes from isent-dev/isent-php (`source.url` and `dist.url`). A package not
//   registered, or backed by another repository, fails the job before anything is tagged.
// - npm (publish-npm.mjs, through verifyNpm and npmSource; `registry.mjs npm` for the JSR gate): the version's SLSA
//   provenance was signed for this repository's release-js.yml on main, names this package and version, covers the
//   published tarball, and `npm audit signatures` verifies it. Its run commit (the provenance's gitCommit) gives the
//   release commit that run published from (workspace.mjs releaseCommit), which must hold the same package code as the
//   commit the caller expects.
import { execFileSync, spawn } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, inflateRawSync } from "node:zlib";
import { annotate, assertVersion, get, isSha, REPOSITORY, setOutput, sha256File, USER_AGENT } from "./lib.mjs";

const standaloneReleaseCommit = (git, at, expectedVersion) => {
  const pkg = JSON.parse(git("show", `${at}:package.json`));
  if (pkg.version !== expectedVersion) {
    throw new Error(`package.json at ${at} is ${pkg.version}, expected ${expectedVersion}`);
  }
  return at;
};

export class NotVerified extends Error {
  constructor(registry, what, reason, url) {
    super(
      `${what} is already on ${registry}, but it could not be verified as a release of ${REPOSITORY}: ${reason}. ` +
        `Nothing was uploaded. Check ${url} by hand (who published it, and from which commit) before releasing again.`,
    );
    this.name = "NotVerified";
  }
}

class NpmProvenancePending extends NotVerified {}

const sameRepo = (value) => typeof value === "string" && value.toLowerCase() === REPOSITORY;
const run = (command, args, options = {}) => execFileSync(command, args, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], ...options });

// PyPI ----------------------------------------------------------------------------------------------------------------

export const checkPypi = async (
  { version, dist, "out-wheel": outWheel, project = "isent" },
  { fetchImpl = fetch, listDir = readdirSync, checksum = sha256File, writeOut = writeFileSync } = {},
) => {
  assertVersion(version, "pep440");
  const local = dist ? listDir(dist).filter((file) => file.endsWith(".whl") || file.endsWith(".tar.gz")) : null;
  if (local && !local.length) throw new Error(`no .whl or .tar.gz in ${dist}`);
  const page = `https://pypi.org/project/${project}/${version}/`;
  const release = await get(`https://pypi.org/pypi/${project}/${version}/json`, { fetchImpl });
  if (release.status === 404) return { published: false, note: `${project} ${version} is not on PyPI` };
  if (release.status !== 200) throw new Error(`PyPI answered ${release.status} for ${project} ${version}`);
  const urls = release.body.urls ?? [];
  const remote = urls.map((file) => file.filename);
  if (remote.length === 0) return { published: false, note: `${project} ${version} has no files on PyPI` };
  const seenRemote = new Set();
  for (const fileInfo of urls) {
    const filename = fileInfo.filename;
    if (!filename || seenRemote.has(filename)) {
      throw new NotVerified("PyPI", `${filename || project}`, "PyPI listed a missing or duplicate filename entry", page);
    }
    seenRemote.add(filename);
    const provenance = await get(`https://pypi.org/integrity/${project}/${version}/${filename}/provenance`, {
      fetchImpl,
      headers: { accept: "application/vnd.pypi.integrity.v1+json" },
    });
    if (provenance.status === 404) throw new NotVerified("PyPI", `${filename}`, "it has no attestation", page);
    if (provenance.status !== 200) throw new Error(`PyPI's integrity API answered ${provenance.status} for ${filename}`);
    const publishers = (provenance.body.attestation_bundles ?? []).map((bundle) => bundle.publisher ?? {});
    const ours = publishers.some(
      (p) => p.kind === "GitHub" && sameRepo(p.repository) && p.workflow === "release.yml" && p.environment === "release",
    );
    if (!ours) {
      const seen = publishers.map((p) => `${p.kind}:${p.repository}/${p.workflow}@${p.environment ?? "no-env"}`).join(", ") || "none";
      throw new NotVerified("PyPI", filename, `its trusted publisher is ${seen}, not ${REPOSITORY}/release.yml@release`, page);
    }
    if (local) {
      if (!local.includes(filename)) {
        throw new NotVerified("PyPI", filename, `it is on PyPI for ${version} but was not produced by this build`, page);
      }
      const remoteDigest = fileInfo.digests?.sha256;
      const localDigest = checksum(join(dist, filename));
      if (!remoteDigest || remoteDigest !== localDigest) {
        throw new NotVerified("PyPI", filename, `its SHA-256 ${remoteDigest ?? "missing"} differs from this build's ${localDigest}`, page);
      }
    }
  }
  const missing = local ? local.filter((file) => !remote.includes(file)) : remote.some((f) => f.endsWith(".whl")) ? [] : ["wheel"];
  if (outWheel && missing.length === 0) {
    const wheels = urls.filter((file) => String(file.filename ?? "").endsWith(".whl"));
    if (wheels.length !== 1) {
      throw new NotVerified("PyPI", `${project} ${version}`, `expected 1 wheel on PyPI, found ${wheels.length}`, page);
    }
    const wheelInfo = wheels[0];
    const expectedSha = String(wheelInfo.digests?.sha256 ?? "").toLowerCase();
    const wheelUrl = String(wheelInfo.url ?? "");
    if (!/^[0-9a-f]{64}$/.test(expectedSha) || !wheelUrl.startsWith("https://")) {
      throw new NotVerified("PyPI", wheelInfo.filename, "missing verified wheel SHA-256 or HTTPS download URL", page);
    }
    const downloaded = await get(wheelUrl, { fetchImpl, json: false });
    if (downloaded.status !== 200 || !downloaded.body) {
      throw new Error(`PyPI wheel download answered ${downloaded.status} for ${wheelInfo.filename}`);
    }
    const actualSha = createHash("sha256").update(downloaded.body).digest("hex");
    if (actualSha !== expectedSha) {
      throw new NotVerified("PyPI", wheelInfo.filename, `downloaded wheel SHA-256 ${actualSha} differs from ${expectedSha}`, page);
    }
    mkdirSync(dirname(outWheel), { recursive: true });
    writeOut(outWheel, downloaded.body);
  }
  return {
    published: missing.length === 0,
    note: missing.length
      ? `${project} ${version}: ${remote.length} file(s) on PyPI verified; to upload: ${missing.join(", ")}`
      : `${project} ${version} is already on PyPI, every file attested by ${REPOSITORY}/release.yml@release`,
  };
};

// crates.io -----------------------------------------------------------------------------------------------------------

export const checkCrates = async (
  { version, crate, "out-crate": outCrate, sha, name = "isent" },
  { fetchImpl = fetch, checksum = sha256File, writeOut = writeFileSync } = {},
) => {
  assertVersion(version, "semver");
  if (sha !== undefined && !isSha(sha)) throw new Error(`bad commit sha ${JSON.stringify(sha)}`);
  const page = `https://crates.io/crates/${name}/${version}`;
  const response = await get(`https://crates.io/api/v1/crates/${name}/${version}`, { fetchImpl });
  if (response.status === 404) return { published: false, note: `${name} ${version} is not on crates.io` };
  if (response.status !== 200) throw new Error(`crates.io answered ${response.status} for ${name} ${version}`);
  const published = response.body.version ?? {};
  if (published.trustpub_data && !sameRepo(published.trustpub_data.repository)) {
    throw new NotVerified(
      "crates.io",
      `${name} ${version}`,
      `trusted publisher is ${published.trustpub_data.repository}, not ${REPOSITORY}`,
      page,
    );
  }
  if (sha && published.trustpub_data?.sha && published.trustpub_data.sha !== sha) {
    throw new NotVerified(
      "crates.io",
      `${name} ${version}`,
      `trusted publisher built commit ${published.trustpub_data.sha}, not ${sha}`,
      page,
    );
  }
  if (crate) {
    const local = checksum(crate);
    if (published.checksum === local) {
      if (outCrate) {
        const crateUrl = `https://static.crates.io/crates/${name}/${name}-${version}.crate`;
        const downloaded = await get(crateUrl, { fetchImpl, json: false });
        if (downloaded.status !== 200 || !downloaded.body) {
          throw new Error(`crates.io crate download answered ${downloaded.status} for ${name} ${version}`);
        }
        const actualSha = createHash("sha256").update(downloaded.body).digest("hex");
        if (actualSha !== local) {
          throw new NotVerified("crates.io", `${name} ${version}`, `downloaded .crate SHA-256 ${actualSha} differs from ${local}`, page);
        }
        mkdirSync(dirname(outCrate), { recursive: true });
        writeOut(outCrate, downloaded.body);
      }
      return { published: true, note: `${name} ${version} is on crates.io with the checksum of the crate packed from this commit` };
    }
    const by = published.trustpub_data
      ? `trusted publishing from ${published.trustpub_data.repository}${published.trustpub_data.sha ? ` (${published.trustpub_data.sha})` : ""}`
      : `${published.published_by?.login ?? "an unknown user"}`;
    throw new NotVerified(
      "crates.io",
      `${name} ${version}`,
      `published by ${by}, checksum ${published.checksum} differs from this commit's ${local}`,
      page,
    );
  }
  if (published.trustpub_data && sameRepo(published.trustpub_data.repository) && (!sha || published.trustpub_data.sha === sha)) {
    return { published: true, note: `${name} ${version} is on crates.io, published from ${REPOSITORY} (${published.trustpub_data.sha})` };
  }
  throw new NotVerified(
    "crates.io",
    `${name} ${version}`,
    "it was not published by trusted publishing at this commit and no crate was given to compare",
    page,
  );
};

// RubyGems ------------------------------------------------------------------------------------------------------------

export const checkRubygems = async (
  { version, gem, "out-gem": outGem, owner, name = "isent" },
  { fetchImpl = fetch, checksum = sha256File, writeOut = writeFileSync } = {},
) => {
  assertVersion(version, "rubygems");
  const page = `https://rubygems.org/gems/${name}/versions/${version}`;
  const expectedOwner = typeof owner === "string" ? owner.trim() : "";
  if (!expectedOwner) {
    throw new NotVerified("RubyGems", `${name} ${version}`, "RUBYGEMS_OWNER is not set, so the gem's owners cannot be checked", page);
  }
  const verifyGemOwners = async ({ allowMissingGem = false } = {}) => {
    const owners = await get(`https://rubygems.org/api/v1/gems/${name}/owners.json`, { fetchImpl });
    if (allowMissingGem && owners.status === 404) return;
    if (owners.status !== 200 || !Array.isArray(owners.body)) {
      throw new Error(`RubyGems owners answered ${owners.status} for ${name}`);
    }
    const handles = owners.body.map((o) => String(o?.handle ?? "").toLowerCase()).filter(Boolean);
    if (!handles.includes(expectedOwner.toLowerCase())) {
      const seen = handles.join(", ") || "none";
      throw new NotVerified("RubyGems", `${name} ${version}`, `its owners are ${seen}, not ${expectedOwner}`, page);
    }
  };
  const response = await get(`https://rubygems.org/api/v2/rubygems/${name}/versions/${version}.json`, { fetchImpl });
  if (response.status === 404) {
    await verifyGemOwners({ allowMissingGem: true });
    return { published: false, note: `${name} ${version} is not on RubyGems` };
  }
  if (response.status !== 200) throw new Error(`RubyGems answered ${response.status} for ${name} ${version}`);
  await verifyGemOwners();
  const local = checksum(gem);
  if (response.body.sha !== local) {
    throw new NotVerified(
      "RubyGems",
      `${name} ${version}`,
      `its SHA-256 ${response.body.sha} differs from this commit's gem ${local}`,
      page,
    );
  }
  if (outGem) {
    const gemUrl =
      typeof response.body.gem_uri === "string" && response.body.gem_uri.startsWith("https://")
        ? response.body.gem_uri
        : `https://rubygems.org/downloads/${name}-${version}.gem`;
    const downloaded = await get(gemUrl, { fetchImpl, json: false });
    if (downloaded.status !== 200 || !downloaded.body) {
      throw new Error(`RubyGems gem download answered ${downloaded.status} for ${name} ${version}`);
    }
    const actualSha = createHash("sha256").update(downloaded.body).digest("hex");
    if (actualSha !== local) {
      throw new NotVerified("RubyGems", `${name} ${version}`, `downloaded .gem SHA-256 ${actualSha} differs from ${local}`, page);
    }
    mkdirSync(dirname(outGem), { recursive: true });
    writeOut(outGem, downloaded.body);
  }
  return { published: true, note: `${name} ${version} is on RubyGems with the SHA-256 of the gem built from this commit` };
};

// Hex -----------------------------------------------------------------------------------------------------------------

export const checkHex = async (
  { version, tarball, "out-tarball": outTarball, name = "isent" },
  { fetchImpl = fetch, checksum = sha256File, writeOut = writeFileSync } = {},
) => {
  assertVersion(version, "semver");
  const page = `https://hex.pm/packages/${name}/${version}`;
  const response = await get(`https://hex.pm/api/packages/${name}/releases/${version}`, { fetchImpl });
  if (response.status === 404) return { published: false, note: `${name} ${version} is not on Hex` };
  if (response.status !== 200) throw new Error(`Hex answered ${response.status} for ${name} ${version}`);
  const local = checksum(tarball);
  if (String(response.body.checksum ?? "").toLowerCase() === local.toLowerCase()) {
    if (outTarball) {
      const tarUrl = `https://repo.hex.pm/tarballs/${name}-${version}.tar`;
      const downloaded = await get(tarUrl, { fetchImpl, json: false });
      if (downloaded.status !== 200 || !downloaded.body) {
        throw new Error(`Hex tarball download answered ${downloaded.status} for ${name} ${version}`);
      }
      const actualSha = createHash("sha256").update(downloaded.body).digest("hex");
      if (actualSha !== local.toLowerCase()) {
        throw new NotVerified("Hex", `${name} ${version}`, `downloaded .tar SHA-256 ${actualSha} differs from ${local}`, page);
      }
      mkdirSync(dirname(outTarball), { recursive: true });
      writeOut(outTarball, downloaded.body);
    }
    // The docs are a separate upload (mix hex.publish docs): a release whose docs upload failed is not complete.
    if (response.body.has_docs !== true) {
      return { published: true, docs: false, note: `${name} ${version} is on Hex with this commit's checksum, but without its docs` };
    }
    return {
      published: true,
      docs: true,
      note: `${name} ${version} is on Hex with the checksum of the package built from this commit, and its docs`,
    };
  }
  const by = response.body.publisher?.username ?? "an unknown user";
  throw new NotVerified(
    "Hex",
    `${name} ${version}`,
    `published by ${by}, checksum ${response.body.checksum} differs from this commit's ${local}`,
    page,
  );
};

// Maven Central -------------------------------------------------------------------------------------------------------

// Imports the signing key into a throwaway keyring and returns verify(file, signature) => boolean.
const gpgVerifier = (signingKey, exec = run) => {
  const home = mkdtempSync(join(tmpdir(), "isent-gpg-"));
  const env = { ...process.env, GNUPGHOME: home };
  exec("gpg", ["--batch", "--quiet", "--import"], { input: signingKey, env });
  return {
    verify: (data, signature) => {
      const file = join(home, "artifact");
      writeFileSync(file, data);
      writeFileSync(`${file}.asc`, signature);
      try {
        return /^\[GNUPG:\] VALIDSIG /m.test(exec("gpg", ["--batch", "--status-fd", "1", "--verify", `${file}.asc`, file], { env }));
      } catch {
        return false; // BADSIG, or a key that is not ours (NO_PUBKEY)
      }
    },
    close: () => {
      try {
        exec("gpgconf", ["--kill", "gpg-agent"], { env });
      } catch {}
      rmSync(home, { recursive: true, force: true });
    },
  };
};

export const MAVEN_ARTIFACTS = ["isent", "isent-spring-boot-starter"];

export const checkMaven = async (
  { version, "out-jar": outJar, "out-m2": outM2, signingKey = process.env.SIGNING_KEY, group = "dev/isent", artifacts = MAVEN_ARTIFACTS },
  { fetchImpl = fetch, verifier = gpgVerifier, writeOut = writeFileSync } = {},
) => {
  assertVersion(version, "semver");
  const base = (artifact) => `https://repo1.maven.org/maven2/${group}/${artifact}/${version}/${artifact}-${version}`;
  const present = [];
  for (const artifact of artifacts) {
    const pom = await get(`${base(artifact)}.pom`, { fetchImpl, json: false });
    if (pom.status === 200) present.push(artifact);
    else if (pom.status !== 404) throw new Error(`Maven Central answered ${pom.status} for ${artifact} ${version}`);
  }
  if (!present.length) return { published: false, missing: [...artifacts], note: `${version} is not on Maven Central` };
  const page = `https://central.sonatype.com/artifact/${group.replaceAll("/", ".")}/${present[0]}/${version}`;
  if (!signingKey)
    throw new NotVerified(
      "Maven Central",
      `${present.join(", ")} ${version}`,
      "SIGNING_KEY is not set, so the signatures cannot be checked",
      page,
    );
  const gpg = verifier(signingKey);
  let verifiedMainJar = null;
  const verifiedMainFiles = new Map();
  try {
    for (const artifact of present) {
      for (const extension of ["pom", "jar", "module"]) {
        const file = await get(`${base(artifact)}.${extension}`, { fetchImpl, json: false });
        const signature = await get(`${base(artifact)}.${extension}.asc`, { fetchImpl, json: false });
        if (file.status !== 200 || signature.status !== 200) {
          throw new NotVerified("Maven Central", `${artifact} ${version}`, `its .${extension} or .${extension}.asc is missing`, page);
        }
        if (!gpg.verify(file.body, signature.body)) {
          throw new NotVerified(
            "Maven Central",
            `${artifact} ${version}`,
            `its .${extension} is not signed with this repository's signing key`,
            page,
          );
        }
        if (artifact === artifacts[0]) {
          verifiedMainFiles.set(extension, file.body);
          if (extension === "jar") verifiedMainJar = file.body;
        }
      }
    }
  } finally {
    gpg.close();
  }
  const missing = artifacts.filter((artifact) => !present.includes(artifact));
  if (outJar && missing.length === 0) {
    if (!verifiedMainJar) throw new Error(`missing verified JAR payload for ${artifacts[0]} ${version}`);
    mkdirSync(dirname(outJar), { recursive: true });
    writeOut(outJar, verifiedMainJar);
  }
  if (outM2 && missing.length === 0) {
    const mainArtifact = artifacts[0];
    const m2Dir = join(outM2, group, mainArtifact, version);
    mkdirSync(m2Dir, { recursive: true });
    for (const ext of ["pom", "jar", "module"]) {
      const payload = verifiedMainFiles.get(ext);
      if (!payload) throw new Error(`missing verified .${ext} payload for ${mainArtifact} ${version}`);
      writeOut(join(m2Dir, `${mainArtifact}-${version}.${ext}`), payload);
    }
  }
  return {
    published: missing.length === 0,
    missing,
    note: `${present.join(", ")} ${version} on Maven Central, signed with this repository's key${missing.length ? `; missing: ${missing.join(", ")}` : ""}`,
  };
};

// NuGet ---------------------------------------------------------------------------------------------------------------

const isNugetCoreProperties = (entryPath) => /^package\/services\/metadata\/core-properties\/[0-9a-f]{32}\.psmdcp$/i.test(entryPath);

const isNugetPackagingMetadata = (entryPath) =>
  entryPath === ".signature.p7s" || entryPath === "[Content_Types].xml" || entryPath === "_rels/.rels" || isNugetCoreProperties(entryPath);

const isForbiddenNugetExecutionEntry = (entryPath) => /^(?:build|buildTransitive|buildCrossTargeting|tools)\//i.test(entryPath);

// Minimal ZIP Central Directory reader for .nupkg verification (supports STORE=0 and DEFLATE=8).
export const readZipEntries = (buffer) => {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const minEocd = Math.max(0, buf.length - 65_557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= minEocd; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a valid ZIP archive (missing EOCD)");
  const diskCount = buf.readUInt16LE(eocd + 8);
  const count = buf.readUInt16LE(eocd + 10);
  if (diskCount !== count) throw new Error("multi-disk ZIP archives are not supported");
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  let offset = cdOffset;
  const entries = new Map();
  const seenLower = new Set();
  const utf8Fatal = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const winReserved = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|CLOCK\$|(?:COM|LPT)[1-9\u00b9\u00b2\u00b3])(?:\..*)?$/i;
  for (let idx = 0; idx < count; idx++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error("corrupt ZIP central directory entry");
    }
    const method = buf.readUInt16LE(offset + 10);
    const compSize = buf.readUInt32LE(offset + 20);
    const uncompSize = buf.readUInt32LE(offset + 24);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    if (offset + 46 + nameLen + extraLen + commentLen > buf.length) {
      throw new Error("truncated ZIP central directory filename/extra");
    }
    const cdNameBytes = buf.subarray(offset + 46, offset + 46 + nameLen);
    offset += 46 + nameLen + extraLen + commentLen;
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error("corrupt ZIP local header");
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (localOffset + 30 + localNameLen > buf.length || dataStart + compSize > buf.length) {
      throw new Error("truncated ZIP entry data");
    }
    const localNameBytes = buf.subarray(localOffset + 30, localOffset + 30 + localNameLen);
    if (!cdNameBytes.equals(localNameBytes)) {
      throw new Error("ZIP local header filename bytes differ from central directory");
    }
    let rawName;
    try {
      rawName = utf8Fatal.decode(cdNameBytes);
    } catch {
      throw new Error("ZIP entry filename is not valid UTF-8");
    }
    if (
      !rawName ||
      rawName.includes("\uFEFF") ||
      rawName.startsWith("/") ||
      rawName.includes("\\") ||
      rawName.includes(":") ||
      // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ASCII control-character rejection for ZIP entry names
      /[\x00-\x1f\x7f]/.test(rawName)
    ) {
      throw new Error(`unsafe ZIP entry path ${rawName}`);
    }
    const isDir = rawName.endsWith("/");
    const trimmedName = isDir ? rawName.slice(0, -1) : rawName;
    const parts = trimmedName.split("/");
    if (!trimmedName || parts.some((part) => !part || part === "." || part === ".." || /[ .]$/.test(part) || winReserved.test(part))) {
      throw new Error(`unsafe ZIP entry path ${rawName}`);
    }
    const lowerName = trimmedName.toLowerCase();
    if (seenLower.has(lowerName)) {
      throw new Error(`duplicate ZIP entry path ${rawName}`);
    }
    seenLower.add(lowerName);
    if (isDir) {
      if (compSize !== 0 || uncompSize !== 0) {
        throw new Error(`non-empty ZIP directory entry ${rawName}`);
      }
      continue;
    }
    const compData = buf.subarray(dataStart, dataStart + compSize);
    let content;
    if (method === 0) content = Buffer.from(compData);
    else if (method === 8) content = inflateRawSync(compData);
    else throw new Error(`unsupported ZIP compression method ${method} for ${rawName}`);
    if (content.length !== uncompSize) throw new Error(`ZIP size mismatch for ${rawName}`);
    entries.set(rawName, content);
  }
  if (offset !== cdOffset + cdSize) {
    throw new Error("ZIP central directory size mismatch");
  }
  return entries;
};

const verifyNupkgContents = ({ id, version, sha, remoteZipBytes, localZipBytes, page }) => {
  let remoteEntries;
  try {
    remoteEntries = readZipEntries(remoteZipBytes);
  } catch (error) {
    throw new NotVerified("NuGet", `${id} ${version}`, `could not read downloaded .nupkg (${error.message})`, page);
  }
  let corePropsCount = 0;
  for (const name of remoteEntries.keys()) {
    if (isForbiddenNugetExecutionEntry(name)) {
      throw new NotVerified("NuGet", `${id} ${version}`, `downloaded .nupkg contains unexpected MSBuild/tools entry ${name}`, page);
    }
    if (isNugetCoreProperties(name)) corePropsCount += 1;
  }
  if (corePropsCount > 1) {
    throw new NotVerified("NuGet", `${id} ${version}`, "downloaded .nupkg contains multiple OPC core-properties entries", page);
  }
  const nuspecEntry = [...remoteEntries.entries()].find(([name]) => name.toLowerCase() === `${id.toLowerCase()}.nuspec`);
  if (!nuspecEntry) {
    throw new NotVerified("NuGet", `${id} ${version}`, `downloaded .nupkg has no ${id}.nuspec`, page);
  }
  const nuspecXml = nuspecEntry[1].toString("utf8");
  const repoTag = nuspecXml.match(/<repository\b[^>]*>/i)?.[0] ?? "";
  const rawRepoUrl = repoTag.match(/\burl="([^"]+)"/i)?.[1] ?? "";
  const repoUrlMatch = /^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?$/i.exec(rawRepoUrl);
  if (!repoUrlMatch || !sameRepo(repoUrlMatch[1])) {
    throw new NotVerified(
      "NuGet",
      `${id} ${version}`,
      `nuspec repository URL is ${rawRepoUrl || "missing"}, not https://github.com/${REPOSITORY}`,
      page,
    );
  }
  if (sha) {
    const repoCommit = repoTag.match(/\bcommit="([^"]+)"/i)?.[1] ?? "";
    if (repoCommit !== sha) {
      throw new NotVerified("NuGet", `${id} ${version}`, `nuspec repository commit is ${repoCommit || "missing"}, not ${sha}`, page);
    }
  }
  if (localZipBytes) {
    const localEntries = readZipEntries(localZipBytes);
    const remotePayload = [...remoteEntries.entries()].filter(([name]) => !isNugetPackagingMetadata(name));
    const localPayload = [...localEntries.entries()].filter(([name]) => !isNugetPackagingMetadata(name));
    if (remotePayload.length !== localPayload.length) {
      throw new NotVerified(
        "NuGet",
        `${id} ${version}`,
        `downloaded .nupkg has ${remotePayload.length} payload file(s), expected ${localPayload.length}`,
        page,
      );
    }
    const localMap = new Map(localPayload);
    for (const [name, remoteBuf] of remotePayload) {
      const localBuf = localMap.get(name);
      if (!localBuf) {
        throw new NotVerified("NuGet", `${id} ${version}`, `downloaded .nupkg has unexpected payload entry ${name}`, page);
      }
      const remoteHash = createHash("sha256").update(remoteBuf).digest("hex");
      const localHash = createHash("sha256").update(localBuf).digest("hex");
      if (remoteHash !== localHash) {
        throw new NotVerified("NuGet", `${id} ${version}`, `payload entry ${name} sha256 ${remoteHash} differs from ${localHash}`, page);
      }
    }
  }
};

const formatMixedEndianGuid = (buf, offset = 0) => {
  const d1 = buf.readUInt32LE(offset).toString(16).padStart(8, "0");
  const d2 = buf
    .readUInt16LE(offset + 4)
    .toString(16)
    .padStart(4, "0");
  const d3 = buf
    .readUInt16LE(offset + 6)
    .toString(16)
    .padStart(4, "0");
  const d4 = buf.subarray(offset + 8, offset + 16).toString("hex");
  return (d1 + d2 + d3 + d4).toUpperCase();
};

// Extracts the Microsoft/NuGet Symbol Server lookup key (`<32-hex uppercase GUID>FFFFFFFF`) from a Portable PDB (`BSJB` `#Pdb` stream).
export const extractPortablePdbSymbolKey = (pdbBuffer) => {
  const buf = Buffer.isBuffer(pdbBuffer) ? pdbBuffer : Buffer.from(pdbBuffer);
  if (buf.length < 32 || buf.subarray(0, 4).toString("ascii") !== "BSJB") {
    throw new Error("not a valid Portable PDB (missing BSJB signature)");
  }
  const rawVersionLen = buf.readUInt32LE(12);
  const versionLen = (rawVersionLen + 3) & ~3;
  const flagsOffset = 16 + versionLen;
  if (rawVersionLen > 1024 || flagsOffset + 4 > buf.length) {
    throw new Error("corrupt Portable PDB metadata header");
  }
  const streamCount = buf.readUInt16LE(flagsOffset + 2);
  let pos = flagsOffset + 4;
  for (let i = 0; i < streamCount; i++) {
    if (pos + 9 > buf.length) throw new Error("truncated Portable PDB stream header");
    const streamOffset = buf.readUInt32LE(pos);
    const streamSize = buf.readUInt32LE(pos + 4);
    pos += 8;
    let nul = pos;
    while (nul < buf.length && buf[nul] !== 0 && nul - pos <= 32) nul++;
    if (nul >= buf.length || buf[nul] !== 0) throw new Error("unterminated Portable PDB stream name");
    const name = buf.subarray(pos, nul).toString("ascii");
    pos = (nul + 4) & ~3;
    if (name === "#Pdb") {
      if (streamSize < 20 || streamOffset + 20 > buf.length) {
        throw new Error("truncated Portable PDB #Pdb stream");
      }
      return `${formatMixedEndianGuid(buf, streamOffset)}FFFFFFFF`;
    }
  }
  throw new Error("Portable PDB has no #Pdb stream");
};

// Extracts the Portable PDB `SymbolChecksum` header value (`<Algorithm>:<lowercase-hex>[;...]`) and `RSDS` CodeView GUID
// recorded in a .NET PE assembly's Debug Directory (`IMAGE_DEBUG_TYPE_PDBCHECKSUM = 19`, `IMAGE_DEBUG_TYPE_CODEVIEW = 2`).
export const extractPeSymbolChecksum = (peBuffer) => {
  const buf = Buffer.isBuffer(peBuffer) ? peBuffer : Buffer.from(peBuffer);
  if (buf.length < 64 || buf.subarray(0, 2).toString("ascii") !== "MZ") {
    throw new Error("not a valid PE assembly (missing MZ header)");
  }
  const peOffset = buf.readUInt32LE(0x3c);
  if (peOffset + 24 > buf.length || buf.subarray(peOffset, peOffset + 4).toString("ascii") !== "PE\0\0") {
    throw new Error("not a valid PE assembly (missing PE signature)");
  }
  const coff = peOffset + 4;
  const numberOfSections = buf.readUInt16LE(coff + 2);
  const sizeOfOptionalHeader = buf.readUInt16LE(coff + 16);
  const opt = coff + 20;
  const secStart = opt + sizeOfOptionalHeader;
  if (sizeOfOptionalHeader < 96 || secStart + numberOfSections * 40 > buf.length) {
    throw new Error("truncated PE optional or section headers");
  }
  const magic = buf.readUInt16LE(opt);
  let rvaCountOff = 0;
  let dataDirsOff = 0;
  if (magic === 0x10b) {
    rvaCountOff = opt + 92;
    dataDirsOff = opt + 96;
  } else if (magic === 0x20b) {
    if (sizeOfOptionalHeader < 112) throw new Error("truncated PE32+ optional header");
    rvaCountOff = opt + 108;
    dataDirsOff = opt + 112;
  } else {
    throw new Error(`unsupported PE optional header magic 0x${magic.toString(16)}`);
  }
  const numberOfRvaAndSizes = buf.readUInt32LE(rvaCountOff);
  if (numberOfRvaAndSizes <= 6 || dataDirsOff + 7 * 8 > secStart) {
    throw new Error("PE assembly has no Debug data directory");
  }
  const debugRva = buf.readUInt32LE(dataDirsOff + 6 * 8);
  const debugSize = buf.readUInt32LE(dataDirsOff + 6 * 8 + 4);
  if (debugRva === 0 || debugSize < 28 || debugSize % 28 !== 0) {
    throw new Error("PE assembly has an empty or invalid Debug directory");
  }
  const sections = [];
  for (let i = 0; i < numberOfSections; i++) {
    const s = secStart + i * 40;
    sections.push({
      vsize: buf.readUInt32LE(s + 8),
      va: buf.readUInt32LE(s + 12),
      rsize: buf.readUInt32LE(s + 16),
      roff: buf.readUInt32LE(s + 20),
    });
  }
  const rvaToOffset = (rva) => {
    for (const s of sections) {
      const span = Math.max(s.vsize, s.rsize);
      if (rva >= s.va && rva < s.va + span) {
        const delta = rva - s.va;
        if (s.rsize > 0 && delta >= s.rsize) return -1;
        return s.roff + delta;
      }
    }
    return -1;
  };
  const debugOff = rvaToOffset(debugRva);
  if (debugOff < 0 || debugOff + debugSize > buf.length) {
    throw new Error("PE Debug directory RVA falls outside section data");
  }
  const checksums = [];
  let codeViewGuid = null;
  for (let off = debugOff; off < debugOff + debugSize; off += 28) {
    const type = buf.readUInt32LE(off + 12);
    const size = buf.readUInt32LE(off + 16);
    const rva = buf.readUInt32LE(off + 20);
    const rawPtr = buf.readUInt32LE(off + 24);
    const dataOff = rawPtr > 0 ? rawPtr : rva > 0 ? rvaToOffset(rva) : -1;
    if (size === 0) continue;
    if (dataOff < 0 || dataOff + size > buf.length) {
      throw new Error(`PE Debug directory entry (type ${type}) points outside file bounds`);
    }
    const data = buf.subarray(dataOff, dataOff + size);
    if (type === 2 && data.length >= 24 && data.subarray(0, 4).toString("ascii") === "RSDS") {
      codeViewGuid = formatMixedEndianGuid(data, 4);
    } else if (type === 19) {
      const nul = data.indexOf(0);
      if (nul <= 0 || nul + 1 >= data.length) {
        throw new Error("malformed PE PdbChecksum debug entry");
      }
      const alg = data.subarray(0, nul).toString("ascii");
      if (!/^[A-Za-z0-9-]+$/.test(alg)) {
        throw new Error(`invalid PE PdbChecksum algorithm ${JSON.stringify(alg)}`);
      }
      checksums.push(
        `${alg}:${data
          .subarray(nul + 1)
          .toString("hex")
          .toLowerCase()}`,
      );
    }
  }
  if (checksums.length === 0) {
    throw new Error("PE assembly has no PdbChecksum (type 19) debug directory entry");
  }
  if (!codeViewGuid) {
    throw new Error("PE assembly has no RSDS CodeView (type 2) debug directory entry");
  }
  return { symbolChecksum: checksums.join(";"), codeViewGuid };
};

export const checkNuget = async (
  { version, dir, sha, ids: rawIds, owner, "out-nupkg": outNupkg },
  { fetchImpl = fetch, listDir = readdirSync, readFile = readFileSync, writeOut = writeFileSync } = {},
) => {
  assertVersion(version, "semver");
  if (sha !== undefined && !isSha(sha)) throw new Error(`bad commit sha ${JSON.stringify(sha)}`);
  const suffix = `.${version}.nupkg`;
  const dirFiles = dir ? listDir(dir) : [];
  const ids = dir
    ? dirFiles.filter((file) => file.endsWith(suffix)).map((file) => file.slice(0, -suffix.length))
    : String(rawIds ?? "Isent")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
  if (!ids.length) throw new Error(dir ? `no *${suffix} in ${dir}` : "no NuGet package IDs given");
  if (dir) {
    for (const id of ids) {
      const snupkgName = `${id}.${version}.snupkg`;
      if (!dirFiles.includes(snupkgName)) {
        throw new Error(`missing expected symbol package ${snupkgName} in ${dir}`);
      }
    }
  }
  const present = [];
  const missingSymbols = [];
  let verifiedIsentNupkg = null;
  for (const id of ids) {
    const index = await get(`https://api.nuget.org/v3-flatcontainer/${id.toLowerCase()}/index.json`, { fetchImpl });
    if (index.status === 200 && (index.body.versions ?? []).includes(version.toLowerCase())) present.push(id);
    else if (index.status !== 200 && index.status !== 404) throw new Error(`NuGet answered ${index.status} for ${id}`);
  }
  if (present.length) {
    const services = await get("https://api.nuget.org/v3/index.json", { fetchImpl });
    const search = services.body?.resources?.find((r) => String(r["@type"]).startsWith("SearchQueryService"))?.["@id"];
    if (!search) throw new Error("NuGet's service index has no SearchQueryService");
    for (const id of present) {
      const page = `https://www.nuget.org/packages/${id}/${version}`;
      if (!owner) throw new NotVerified("NuGet", `${id} ${version}`, "NUGET_USER is not set, so its owners cannot be checked", page);
      const result = await get(`${search}?q=packageid:${encodeURIComponent(id)}&prerelease=true&semVerLevel=2.0.0`, { fetchImpl });
      const entry = result.body?.data?.find((d) => String(d.id).toLowerCase() === id.toLowerCase());
      const owners = [entry?.owners ?? []].flat().map((o) => String(o).toLowerCase());
      if (!owners.includes(owner.toLowerCase())) {
        const seen = owners.length ? owners.join(", ") : "none listed yet (the search index can lag a few minutes)";
        throw new NotVerified("NuGet", `${id} ${version}`, `its owners are ${seen}, not ${owner}`, page);
      }
      const lowerId = id.toLowerCase();
      const lowerVer = version.toLowerCase();
      const nupkg = await get(`https://api.nuget.org/v3-flatcontainer/${lowerId}/${lowerVer}/${lowerId}.${lowerVer}.nupkg`, {
        fetchImpl,
        json: false,
      });
      if (nupkg.status !== 200 || !nupkg.body) {
        throw new NotVerified("NuGet", `${id} ${version}`, `could not download .nupkg from flatcontainer (HTTP ${nupkg.status})`, page);
      }
      const localBytes = dir ? readFile(join(dir, `${id}.${version}.nupkg`)) : null;
      verifyNupkgContents({ id, version, sha, remoteZipBytes: nupkg.body, localZipBytes: localBytes, page });
      if (lowerId === "isent") verifiedIsentNupkg = nupkg.body;

      const snupkgName = `${id}.${version}.snupkg`;
      if (dir) {
        const localAssemblyByLowerPath = new Map(
          [...readZipEntries(localBytes).entries()].map(([k, v]) => [k.replaceAll("\\", "/").toLowerCase(), v]),
        );
        const snupkgEntries = readZipEntries(readFile(join(dir, snupkgName)));
        const pdbEntries = [...snupkgEntries.entries()].filter(([entryName]) => entryName.toLowerCase().endsWith(".pdb"));
        if (pdbEntries.length === 0) {
          throw new Error(`${snupkgName} contains no .pdb symbol entries`);
        }
        for (const [entryName, localPdb] of pdbEntries) {
          const normStem = entryName
            .replaceAll("\\", "/")
            .replace(/\.pdb$/i, "")
            .toLowerCase();
          const matchingAssembly = localAssemblyByLowerPath.get(`${normStem}.dll`) ?? localAssemblyByLowerPath.get(`${normStem}.exe`);
          if (!matchingAssembly) {
            throw new Error(`${snupkgName} entry ${entryName} has no matching .dll/.exe assembly in ${id}.${version}.nupkg`);
          }
          const { symbolChecksum, codeViewGuid } = extractPeSymbolChecksum(matchingAssembly);
          const pdbFile = basename(entryName).toLowerCase();
          const symbolKey = extractPortablePdbSymbolKey(localPdb);
          if (symbolKey.slice(0, 32) !== codeViewGuid) {
            throw new Error(`${snupkgName} entry ${entryName} GUID (${symbolKey.slice(0, 32)}) does not match assembly (${codeViewGuid})`);
          }
          const remotePdb = await get(`https://symbols.nuget.org/download/symbols/${pdbFile}/${symbolKey}/${pdbFile}`, {
            fetchImpl,
            json: false,
            headers: { SymbolChecksum: symbolChecksum },
          });
          if (remotePdb.status === 404) {
            if (!missingSymbols.includes(id)) missingSymbols.push(id);
            continue;
          }
          if (remotePdb.status !== 200 || !remotePdb.body) {
            throw new Error(`NuGet symbol server answered ${remotePdb.status} for ${pdbFile}`);
          }
          const remoteHash = createHash("sha256").update(remotePdb.body).digest("hex");
          const localHash = createHash("sha256").update(localPdb).digest("hex");
          if (remoteHash !== localHash) {
            throw new NotVerified("NuGet", `${id} ${version}`, `symbol ${entryName} sha256 ${remoteHash} differs from ${localHash}`, page);
          }
        }
      }
    }
  }
  const missing = ids.filter((id) => !present.includes(id));
  const symbolsNote = missingSymbols.length ? `; symbols to push: ${missingSymbols.join(", ")}` : "";
  const allPublished = missing.length === 0 && missingSymbols.length === 0;
  if (outNupkg && allPublished) {
    if (!verifiedIsentNupkg) throw new Error(`missing verified Isent.${version}.nupkg payload`);
    mkdirSync(dirname(outNupkg), { recursive: true });
    writeOut(outNupkg, verifiedIsentNupkg);
  }
  return {
    published: allPublished,
    note: `${version}: on NuGet, owned by ${owner}, and verified against ${dir ? "built .nupkg payload" : sha ? `commit ${sha}` : "nuspec"}: ${present.join(", ") || "none"}; to push: ${missing.join(", ") || "none"}${symbolsNote}`,
  };
};

// Go module proxy -----------------------------------------------------------------------------------------------------

const walkTreeHashes = (rootDir) => {
  const files = new Map();
  const visit = (current) => {
    for (const name of readdirSync(current)) {
      if (name === ".git") continue;
      const full = join(current, name);
      const info = statSync(full);
      if (info.isDirectory()) {
        if (existsSync(join(full, "go.mod"))) continue;
        visit(full);
      } else if (info.isFile()) {
        const rel = relative(rootDir, full).replaceAll("\\", "/");
        files.set(rel, sha256File(full));
      }
    }
  };
  visit(rootDir);
  return files;
};

export const checkGo = async ({ version, dir, ref, modulePath = "isent.dev/go" }, { exec = run } = {}) => {
  assertVersion(version, "semver");
  const page = `https://pkg.go.dev/${modulePath}@v${version}`;
  const scratch = mkdtempSync(join(tmpdir(), "isent-go-check-"));
  try {
    writeFileSync(join(scratch, "go.mod"), "module check\n\ngo 1.25\n");
    let downloadJson;
    try {
      downloadJson = exec("go", ["mod", "download", "-json", `${modulePath}@v${version}`], {
        cwd: scratch,
        env: { ...process.env, GOPROXY: process.env.GOPROXY || "https://proxy.golang.org", GOFLAGS: "-mod=mod" },
      });
    } catch (error) {
      const msg = String(error.stderr || error.stdout || error.message);
      if (/not found|unknown revision|404|410/i.test(msg)) {
        return { published: false, note: `${modulePath}@v${version} is not on proxy.golang.org` };
      }
      throw error;
    }
    const parsed = JSON.parse(downloadJson);
    if (parsed.Error) {
      if (/not found|unknown revision|404|410/i.test(parsed.Error)) {
        return { published: false, note: `${modulePath}@v${version} is not on proxy.golang.org` };
      }
      throw new Error(parsed.Error);
    }
    if (!parsed.Dir) throw new Error(`go mod download returned no Dir for ${modulePath}@v${version}`);
    let expectedFiles;
    if (ref) {
      const tarBytes = execFileSync("git", ["archive", "--format=tar", ref], {
        cwd: repositoryRoot,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const tarEntries = parseTarEntries(tarBytes);
      const subModPrefixes = [...tarEntries.keys()].filter((p) => p.endsWith("/go.mod")).map((p) => p.slice(0, -6));
      expectedFiles = new Map();
      for (const [relPath, entry] of tarEntries) {
        if (relPath === ".git" || relPath.startsWith(".git/") || relPath.includes("/.git/")) continue;
        if (subModPrefixes.some((prefix) => relPath.startsWith(prefix))) continue;
        expectedFiles.set(relPath, entry.sha256);
      }
    } else {
      expectedFiles = walkTreeHashes(dir ?? repositoryRoot);
    }
    const actualFiles = walkTreeHashes(parsed.Dir);
    for (const [relPath, expectedSha] of expectedFiles) {
      const actualSha = actualFiles.get(relPath);
      if (!actualSha) throw new NotVerified("proxy.golang.org", `${modulePath}@v${version}`, `missing file ${relPath}`, page);
      if (actualSha !== expectedSha) {
        throw new NotVerified(
          "proxy.golang.org",
          `${modulePath}@v${version}`,
          `file ${relPath} has sha256 ${actualSha}, expected ${expectedSha}`,
          page,
        );
      }
    }
    for (const relPath of actualFiles.keys()) {
      if (!expectedFiles.has(relPath)) {
        throw new NotVerified("proxy.golang.org", `${modulePath}@v${version}`, `unexpected extra file ${relPath}`, page);
      }
    }
    return {
      published: true,
      note: `${modulePath}@v${version} on proxy.golang.org matches ${ref ?? dir ?? "."} (${expectedFiles.size} files)`,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

// JSR -----------------------------------------------------------------------------------------------------------------

const readNullTerminated = (buf) => {
  const nul = buf.indexOf(0);
  return buf.subarray(0, nul >= 0 ? nul : buf.length).toString("utf8");
};

export const parseTarEntries = (tarBuffer) => {
  const buf = Buffer.isBuffer(tarBuffer) ? tarBuffer : Buffer.from(tarBuffer);
  const entries = new Map();
  let offset = 0;
  let nextPathOverride = null;
  while (offset + 512 <= buf.length) {
    const header = buf.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const rawName = readNullTerminated(header.subarray(0, 100));
    const sizeText = readNullTerminated(header.subarray(124, 136)).trim();
    const size = sizeText ? Number.parseInt(sizeText, 8) : 0;
    const typeflag = header[156] === 0 ? "0" : String.fromCharCode(header[156]);
    const prefix = readNullTerminated(header.subarray(345, 500));
    offset += 512;
    const data = buf.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;

    if (typeflag === "L") {
      nextPathOverride = readNullTerminated(data);
      continue;
    }
    if (typeflag === "x") {
      const pax = data.toString("utf8");
      for (const line of pax.split("\n")) {
        const space = line.indexOf(" ");
        if (space > 0) {
          const kv = line.slice(space + 1);
          if (kv.startsWith("path=")) nextPathOverride = kv.slice(5);
        }
      }
      continue;
    }
    const combined = nextPathOverride ?? (prefix ? `${prefix}/${rawName}` : rawName);
    nextPathOverride = null;
    if (typeflag !== "0") continue;
    const cleanRel = combined.replace(/^\.\/+/, "").replace(/^\/+/, "");
    const parts = cleanRel.split("/");
    if (!cleanRel || parts.some((part) => !part || part === "." || part === "..")) {
      throw new Error(`unsafe tar entry path ${combined}`);
    }
    if (entries.has(cleanRel)) {
      throw new Error(`duplicate tar entry path ${cleanRel}`);
    }
    entries.set(cleanRel, {
      bytes: Buffer.from(data),
      size: data.length,
      sha256: createHash("sha256").update(data).digest("hex"),
    });
  }
  return entries;
};

// Runs the workspace's locked `jsr publish` against an ephemeral 127.0.0.1 loopback server to capture the exact
// transformed tarball JSR receives (including `.ts` extension and `jsr.json` `imports` rewrites).
export const packJsrManifest = async (dir, { ref } = {}) => {
  let workDir = resolve(dir);
  let tempExtract = null;
  const binName = process.platform === "win32" ? "jsr.cmd" : "jsr";
  let jsrBin = join(repositoryRoot, "node_modules", ".bin", binName);
  if (ref) {
    const relDir =
      workDir === repositoryRoot
        ? ""
        : workDir.startsWith(`${repositoryRoot}/`)
          ? workDir.slice(repositoryRoot.length + 1)
          : relative(repositoryRoot, workDir);
    if (relDir.startsWith("..")) throw new Error(`bad JSR package directory ${dir}`);
    const archiveTar = execFileSync("git", ["archive", "--format=tar", ref], {
      cwd: repositoryRoot,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    tempExtract = mkdtempSync(join(tmpdir(), "isent-jsr-pack-"));
    for (const [relPath, entry] of parseTarEntries(archiveTar)) {
      const dest = join(tempExtract, relPath);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, entry.bytes);
    }
    execFileSync("bun", ["install", "--frozen-lockfile", "--ignore-scripts"], {
      cwd: tempExtract,
      stdio: ["ignore", "pipe", "pipe"],
    });
    workDir = relDir ? join(tempExtract, relDir) : tempExtract;
    jsrBin = join(tempExtract, "node_modules", ".bin", binName);
  }
  let capturedGzip = null;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      if (req.method === "POST") {
        capturedGzip = Buffer.concat(chunks);
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "localPackCapture", message: "captured local JSR tarball" }));
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      }
    });
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  try {
    let stderr = "";
    await new Promise((resolveProc, rejectProc) => {
      const child = spawn(jsrBin, ["publish", "--allow-dirty", "--token", "jsr_local_pack"], {
        cwd: workDir,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          JSR_URL: `http://127.0.0.1:${port}/`,
          NO_PROXY: "127.0.0.1,localhost",
          no_proxy: "127.0.0.1,localhost",
          HTTP_PROXY: "",
          HTTPS_PROXY: "",
          http_proxy: "",
          https_proxy: "",
        },
      });
      child.stderr.on("data", (d) => {
        stderr += d.toString("utf8");
      });
      child.on("error", rejectProc);
      child.on("close", () => resolveProc());
    });
    if (!capturedGzip) {
      throw new Error(`jsr publish did not produce a package tarball: ${stderr.trim().split("\n").slice(-5).join(" ")}`);
    }
    return parseTarEntries(gunzipSync(capturedGzip));
  } finally {
    await new Promise((done) => server.close(done));
    if (tempExtract) rmSync(tempExtract, { recursive: true, force: true });
  }
};

export const MAX_JSR_META_BYTES = 4 * 1024 * 1024;
const MAX_JSON_TOKEN_CHARS = 262_144;

// Incremental streaming JSON parser that processes decoded UTF-8 chunks without buffering the full JSON text,
// rejecting duplicate member names (including Unicode-escaped duplicates) and __proto__ keys immediately on key close.
const createUniqueKeyJsonPushParser = () => {
  const containers = [];
  let mode = "value";
  let stringForKey = false;
  let stringEscaped = false;
  let tokenChars = [];
  let tokenLen = 0;
  let hasRoot = false;
  let rootVal;
  let offset = 0;

  const isWs = (ch) => ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
  const pushTokenChar = (ch) => {
    tokenLen += 1;
    if (tokenLen > MAX_JSON_TOKEN_CHARS) throw new Error(`JSON token exceeds ${MAX_JSON_TOKEN_CHARS} characters`);
    tokenChars.push(ch);
  };
  const emitValue = (val) => {
    if (containers.length === 0) {
      if (hasRoot) throw new Error(`unexpected trailing JSON content at offset ${offset}`);
      hasRoot = true;
      rootVal = val;
      mode = "done";
      return;
    }
    const top = containers[containers.length - 1];
    if (top.type === "object") {
      Object.defineProperty(top.obj, top.currentKey, { value: val, enumerable: true, configurable: true, writable: true });
      top.currentKey = null;
      top.state = "comma_or_end";
      mode = "container";
    } else {
      top.arr.push(val);
      top.state = "comma_or_end";
      mode = "container";
    }
  };
  const startString = (forKey) => {
    mode = "string";
    stringForKey = forKey;
    stringEscaped = false;
    tokenChars = ['"'];
    tokenLen = 1;
  };
  const feedChar = (ch) => {
    for (;;) {
      if (mode === "string") {
        pushTokenChar(ch);
        if (stringEscaped) {
          stringEscaped = false;
          return;
        }
        if (ch === "\\") {
          stringEscaped = true;
          return;
        }
        if (ch === '"') {
          const parsedStr = JSON.parse(tokenChars.join(""));
          tokenChars = [];
          tokenLen = 0;
          if (stringForKey) {
            if (parsedStr === "__proto__") throw new Error('forbidden JSON object key "__proto__"');
            const top = containers[containers.length - 1];
            if (top.keys.has(parsedStr)) throw new Error(`duplicate JSON object key ${JSON.stringify(parsedStr)}`);
            top.keys.add(parsedStr);
            top.currentKey = parsedStr;
            top.state = "colon";
            mode = "container";
          } else {
            emitValue(parsedStr);
          }
        }
        return;
      }
      if (mode === "primitive") {
        if (isWs(ch) || ch === "," || ch === "}" || ch === "]") {
          const rawToken = tokenChars.join("");
          tokenChars = [];
          tokenLen = 0;
          emitValue(JSON.parse(rawToken));
          continue;
        }
        pushTokenChar(ch);
        return;
      }
      if (mode === "container") {
        if (isWs(ch)) return;
        const top = containers[containers.length - 1];
        if (top.type === "object") {
          if (top.state === "key_or_end") {
            if (ch === "}") {
              containers.pop();
              emitValue(top.obj);
              return;
            }
            if (ch === '"') {
              startString(true);
              return;
            }
            throw new Error(`expected JSON string at offset ${offset}`);
          }
          if (top.state === "key_only") {
            if (ch === '"') {
              startString(true);
              return;
            }
            throw new Error(`expected JSON string at offset ${offset}`);
          }
          if (top.state === "colon") {
            if (ch !== ":") throw new Error(`expected ':' after key ${JSON.stringify(top.currentKey)}`);
            top.state = "val";
            mode = "value";
            return;
          }
          if (top.state === "comma_or_end") {
            if (ch === "}") {
              containers.pop();
              emitValue(top.obj);
              return;
            }
            if (ch === ",") {
              top.state = "key_only";
              return;
            }
            throw new Error(`expected ',' or '}' at offset ${offset}`);
          }
        } else {
          if (top.state === "elem_or_end") {
            if (ch === "]") {
              containers.pop();
              emitValue(top.arr);
              return;
            }
            top.state = "val";
            mode = "value";
            continue;
          }
          if (top.state === "comma_or_end") {
            if (ch === "]") {
              containers.pop();
              emitValue(top.arr);
              return;
            }
            if (ch === ",") {
              top.state = "val";
              mode = "value";
              return;
            }
            throw new Error(`expected ',' or ']' at offset ${offset}`);
          }
        }
      }
      if (mode === "value") {
        if (isWs(ch)) return;
        if (ch === "{") {
          containers.push({ type: "object", obj: {}, keys: new Set(), state: "key_or_end", currentKey: null });
          mode = "container";
          return;
        }
        if (ch === "[") {
          containers.push({ type: "array", arr: [], state: "elem_or_end" });
          mode = "container";
          return;
        }
        if (ch === '"') {
          startString(false);
          return;
        }
        if (ch === "," || ch === "}" || ch === "]" || ch === ":") {
          throw new Error(`unexpected token at offset ${offset}`);
        }
        mode = "primitive";
        tokenChars = [ch];
        tokenLen = 1;
        return;
      }
      if (mode === "done") {
        if (isWs(ch)) return;
        throw new Error(`unexpected trailing JSON content at offset ${offset}`);
      }
      throw new Error(`unexpected parser state at offset ${offset}`);
    }
  };

  return {
    write(chunkText) {
      for (let i = 0; i < chunkText.length; i++) {
        feedChar(chunkText[i]);
        offset += 1;
      }
    },
    finish() {
      if (mode === "string") throw new Error("unterminated JSON string");
      if (mode === "primitive") {
        const rawToken = tokenChars.join("");
        tokenChars = [];
        tokenLen = 0;
        emitValue(JSON.parse(rawToken));
      }
      if (mode !== "done" || containers.length > 0 || !hasRoot) {
        throw new Error("unexpected end of JSON input");
      }
      return rootVal;
    },
  };
};

export const parseJsonUniqueKeys = (rawText) => {
  const parser = createUniqueKeyJsonPushParser();
  if (typeof rawText === "string") {
    parser.write(rawText);
  } else {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    parser.write(decoder.decode(rawText));
  }
  return parser.finish();
};

// Streams a fetch Response body directly into the incremental unique-key JSON parser, enforcing maxBytes at the reader
// without buffering the complete response in memory.
export const parseJsonUniqueKeysStream = async (response, { maxBytes = MAX_JSR_META_BYTES, onBytes = null } = {}) => {
  const parser = createUniqueKeyJsonPushParser();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let totalBytes = 0;
  if (response?.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const bytes = value instanceof Uint8Array ? value : Buffer.from(value);
        totalBytes += bytes.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`JSON response exceeds ${maxBytes} bytes`);
        }
        onBytes?.(bytes);
        parser.write(decoder.decode(bytes, { stream: true }));
      }
      parser.write(decoder.decode());
      return parser.finish();
    } finally {
      reader.releaseLock?.();
    }
  }
  const fallback = Buffer.from(await response.arrayBuffer());
  if (fallback.byteLength > maxBytes) {
    throw new Error(`JSON response exceeds ${maxBytes} bytes`);
  }
  onBytes?.(fallback);
  parser.write(decoder.decode(fallback));
  return parser.finish();
};

const fetchStreamingResponse = async (url, { fetchImpl = fetch, attempts = 3 } = {}) => {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetchImpl(url, { headers: { "user-agent": USER_AGENT } });
      if (response.status >= 500 && attempt < attempts) {
        await response.body?.cancel?.().catch(() => {});
        lastError = new Error(`${url}: ${response.status}`);
      } else {
        return response;
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((done) => setTimeout(done, attempt * 500));
  }
  throw lastError;
};

export const checkJsr = async (
  { version, dir, ref, "out-meta": outMeta, scope = "isent", name = "isent", maxMetaBytes = MAX_JSR_META_BYTES },
  { fetchImpl = fetch, pack = packJsrManifest, writeOut = writeFileSync } = {},
) => {
  assertVersion(version, "semver");
  const page = `https://jsr.io/@${scope}/${name}@${version}`;
  const meta = await get(`https://jsr.io/@${scope}/${name}/meta.json`, { fetchImpl });
  if (meta.status === 404 || (meta.status === 200 && !meta.body.versions?.[version])) {
    return { published: false, note: `@${scope}/${name}@${version} is not on JSR` };
  }
  if (meta.status !== 200) throw new Error(`jsr.io answered ${meta.status} for @${scope}/${name}/meta.json`);
  const pkg = await get(`https://api.jsr.io/scopes/${scope}/packages/${name}`, { fetchImpl });
  const repo = pkg.body?.githubRepository;
  const linked = repo ? `${repo.owner}/${repo.name}` : null;
  if (!sameRepo(linked)) {
    throw new NotVerified("JSR", `@${scope}/${name}@${version}`, `the package is linked to ${linked ?? "no repository"}`, page);
  }
  let metaSha256;
  if (dir) {
    const vmetaResponse = await fetchStreamingResponse(`https://jsr.io/@${scope}/${name}/${version}_meta.json`, { fetchImpl });
    if (vmetaResponse.status !== 200) {
      await vmetaResponse.body?.cancel?.().catch(() => {});
      throw new Error(`jsr.io answered ${vmetaResponse.status} for @${scope}/${name}/${version}_meta.json`);
    }
    const metaHash = createHash("sha256");
    const metaChunks = outMeta ? [] : null;
    let vmetaBody;
    try {
      vmetaBody = await parseJsonUniqueKeysStream(vmetaResponse, {
        maxBytes: maxMetaBytes,
        onBytes: (chunk) => {
          metaHash.update(chunk);
          if (metaChunks) metaChunks.push(Buffer.from(chunk));
        },
      });
    } catch (error) {
      throw new NotVerified("JSR", `@${scope}/${name}@${version}`, `invalid version manifest JSON (${error.message})`, page);
    }
    metaSha256 = metaHash.digest("hex");
    const manifest = vmetaBody?.manifest ?? {};
    const entries = Object.entries(manifest);
    if (entries.length === 0) throw new NotVerified("JSR", `@${scope}/${name}@${version}`, "its version manifest is empty", page);
    const packed = await pack(dir, { ref });
    const seenPaths = new Set();
    for (const [relPath, info] of entries) {
      const cleanRel = relPath.replace(/^\/+/, "");
      const parts = cleanRel.split("/");
      if (!cleanRel || parts.some((part) => !part || part === "." || part === "..")) {
        throw new NotVerified("JSR", `@${scope}/${name}@${version}`, `manifest path ${relPath} is not safe`, page);
      }
      if (seenPaths.has(cleanRel)) {
        throw new NotVerified("JSR", `@${scope}/${name}@${version}`, `manifest contains duplicate normalized path ${cleanRel}`, page);
      }
      seenPaths.add(cleanRel);
      const localEntry = packed.get(cleanRel);
      if (!localEntry) {
        throw new NotVerified("JSR", `@${scope}/${name}@${version}`, `published file ${cleanRel} is not in ${dir}`, page);
      }
      const expected = String(info?.checksum ?? "").replace(/^sha256-/, "");
      if (localEntry.sha256 !== expected) {
        throw new NotVerified(
          "JSR",
          `@${scope}/${name}@${version}`,
          `published file ${cleanRel} has sha256 ${expected}, not ${localEntry.sha256}`,
          page,
        );
      }
      if (typeof info?.size !== "number" || !Number.isInteger(info.size) || info.size !== localEntry.size) {
        throw new NotVerified(
          "JSR",
          `@${scope}/${name}@${version}`,
          `published file ${cleanRel} has size ${info?.size ?? "missing"}, not ${localEntry.size}`,
          page,
        );
      }
    }
    if (seenPaths.size !== packed.size) {
      throw new NotVerified(
        "JSR",
        `@${scope}/${name}@${version}`,
        `published manifest has ${seenPaths.size} file(s), expected ${packed.size} from local JSR publish payload`,
        page,
      );
    }
    if (outMeta && metaChunks) {
      mkdirSync(dirname(outMeta), { recursive: true });
      writeOut(outMeta, Buffer.concat(metaChunks));
    }
  }
  return {
    published: true,
    ...(metaSha256 ? { metaSha256 } : {}),
    note: `@${scope}/${name}@${version} is on JSR, linked to ${REPOSITORY}${dir ? ` and matching ${dir} publish payload` : ""}`,
  };
};

// Packagist -----------------------------------------------------------------------------------------------------------

export const PACKAGIST_REPOSITORY = "isent-dev/isent-php";

// Composer 2 metadata (https://repo.packagist.org/p2/<name>.json) is "minified": each version lists only the keys that
// differ from the one before it, and "__unset" removes a key.
export const expandComposerVersions = (versions = []) => {
  const expanded = [];
  let previous = {};
  for (const entry of versions) {
    const current = { ...previous };
    for (const [key, value] of Object.entries(entry)) {
      if (value === "__unset") delete current[key];
      else current[key] = value;
    }
    expanded.push(current);
    previous = current;
  }
  return expanded;
};

const fromMirror = (entry, repository) => {
  const source = String(entry.source?.url ?? "").toLowerCase();
  const dist = String(entry.dist?.url ?? "").toLowerCase();
  const repo = repository.toLowerCase();
  const sourceOk = [`https://github.com/${repo}`, `https://github.com/${repo}.git`].includes(source);
  const distOk = !entry.dist || dist.startsWith(`https://api.github.com/repos/${repo}/`);
  return sourceOk && distOk;
};

export const checkPackagist = async (
  { version, sha, name = "isent/isent", repository = PACKAGIST_REPOSITORY },
  { fetchImpl = fetch } = {},
) => {
  assertVersion(version, "semver");
  if (sha !== undefined && !isSha(sha)) throw new Error(`bad split sha ${JSON.stringify(sha)}`);
  const page = `https://packagist.org/packages/${name}`;
  const entries = [];
  let registered = false;
  for (const file of [name, `${name}~dev`]) {
    const response = await get(`https://repo.packagist.org/p2/${file}.json`, { fetchImpl });
    if (response.status === 404) continue;
    if (response.status !== 200) throw new Error(`Packagist answered ${response.status} for ${file}.json`);
    registered = true;
    for (const entry of expandComposerVersions(response.body?.packages?.[name] ?? [])) {
      if (!fromMirror(entry, repository)) {
        const from = entry.source?.url ?? entry.dist?.url ?? "an unknown repository";
        throw new NotVerified("Packagist", `${name} ${entry.version}`, `it is served from ${from}, not ${repository}`, page);
      }
      entries.push(entry);
    }
  }
  // Never a warning: a release that Packagist will not serve is not a release. Require at least one verified mirror
  // entry (an empty 200 metadata response proves neither registration nor mirror ownership).
  if (!registered || entries.length === 0) {
    throw new Error(`${name} is not on Packagist: submit https://github.com/${repository} as ${name} on packagist.org, then re-run`);
  }
  const matches = entries.filter((e) => e.version === version || e.version === `v${version}`);
  const listed = matches.length > 0;
  if (listed && sha) {
    const expectedSha = sha.toLowerCase();
    const escapedRepo = repository.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const distZipballRe = new RegExp(`^https://api\\.github\\.com/repos/${escapedRepo}/zipball/([0-9a-f]{40,64})$`, "i");
    for (const match of matches) {
      const sourceRef = typeof match.source?.reference === "string" ? match.source.reference.toLowerCase() : "";
      const distUrl = typeof match.dist?.url === "string" ? match.dist.url : "";
      const distUrlSha = distUrl.match(distZipballRe)?.[1]?.toLowerCase() ?? "";
      const distRef = typeof match.dist?.reference === "string" ? match.dist.reference.toLowerCase() : "";
      if (sourceRef !== expectedSha || !match.dist || distRef !== expectedSha || distUrlSha !== expectedSha) {
        const observed = [sourceRef, distRef, distUrlSha].find((ref) => ref && ref !== expectedSha) || "missing-reference";
        throw new NotVerified(
          "Packagist",
          `${name} ${match.version}`,
          `Packagist serves commit ${observed}, not split commit ${sha}`,
          page,
        );
      }
    }
  }
  return {
    published: listed,
    note: `${name} on Packagist is served from ${repository} (${entries.length} version(s)${listed ? `, ${version} among them${sha ? ` at ${sha}` : ""}` : `; ${version} not listed yet`})`,
  };
};

// npm -----------------------------------------------------------------------------------------------------------------

export const NPM_WORKFLOW = `https://github.com/${REPOSITORY}/.github/workflows/release.yml@refs/heads/main`;

const bundleCertificate = (bundle) =>
  bundle?.verificationMaterial?.certificate?.rawBytes ?? bundle?.verificationMaterial?.x509CertificateChain?.certificates?.[0]?.rawBytes;

const canonicalJson = (val) => {
  if (val === null || typeof val !== "object") return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(val)
    .filter((k) => val[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(val[k])}`).join(",")}}`;
};

const canonicalBundleSha256 = (bundle) =>
  createHash("sha256")
    .update(canonicalJson(bundle ?? null))
    .digest("hex");

// The npm audit signatures run: writes a synthetic single-package lockfileVersion-3 tree bound to the exact
// dist.tarball URL and dist.integrity SHA-512 (never invoking `npm install` or resolving any transitive dependency),
// verifies its registry signatures and Sigstore attestations cryptographically, and returns the exact authenticated
// attestation bundles (`--include-attestations`).
const auditSignatures = (name, version, optionsOrExec = {}) => {
  const opts = typeof optionsOrExec === "function" ? { exec: optionsOrExec } : (optionsOrExec ?? {});
  const exec = opts.exec ?? run;
  const tarball = opts.tarball;
  const integrity = opts.integrity;
  if (typeof tarball !== "string" || !tarball.startsWith("https://")) {
    throw new Error(`missing HTTPS dist.tarball URL for ${name}@${version}`);
  }
  if (typeof integrity !== "string" || !integrity.startsWith("sha512-")) {
    throw new Error(`missing sha512 dist.integrity for ${name}@${version}`);
  }
  const dir = mkdtempSync(join(tmpdir(), "isent-npm-audit-"));
  const cacheDir = join(dir, ".npm-cache");
  try {
    writeFileSync(
      join(dir, "package.json"),
      `${JSON.stringify({ name: "isent-npm-audit", private: true, dependencies: { [name]: version } }, null, 2)}\n`,
    );
    writeFileSync(
      join(dir, "package-lock.json"),
      `${JSON.stringify(
        {
          name: "isent-npm-audit",
          version: "0.0.0",
          lockfileVersion: 3,
          requires: true,
          packages: {
            "": { name: "isent-npm-audit", version: "0.0.0", dependencies: { [name]: version } },
            [`node_modules/${name}`]: { version, resolved: tarball, integrity },
          },
        },
        null,
        2,
      )}\n`,
    );
    mkdirSync(join(dir, "node_modules", name), { recursive: true });
    writeFileSync(join(dir, "node_modules", name, "package.json"), `${JSON.stringify({ name, version })}\n`);
    const raw = exec("npm", ["audit", "signatures", "--json", "--include-attestations", "--cache", cacheDir], { cwd: dir });
    const report = JSON.parse(raw);
    if ((report.invalid?.length ?? 0) > 0 || (report.missing?.length ?? 0) > 0) {
      throw new Error("npm audit signatures reported invalid or missing signatures or attestations");
    }
    const entry = (report.verified ?? []).find((v) => v?.name === name && v?.version === version);
    if (!entry || !Array.isArray(entry.attestationBundles) || entry.attestationBundles.length === 0) {
      throw new Error(`npm audit signatures returned no verified attestation bundles for ${name}@${version}`);
    }
    return entry.attestationBundles;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

// Throws NotVerified unless name@version on npm carries SLSA provenance authenticated by `npm audit signatures`,
// matching the exact fetched attestation bundle bytes, signed for this repository's release-js.yml on main, naming
// name@version, covering the tarball npm serves on that exact subject, and naming this repository's source URI for its
// gitCommit. Returns the run commit and verified SHA-512 from the authenticated bundle.
export const verifyNpm = async (name, version, { repo = REPOSITORY, fetchImpl = fetch, exec = run, audit = auditSignatures } = {}) => {
  assertVersion(version, "semver");
  const id = `${name}@${version}`;
  const page = `https://www.npmjs.com/package/${name}/v/${version}`;
  const fail = (reason) => new NotVerified("npm", id, reason, page);
  const meta = JSON.parse(exec("npm", ["view", id, "--json"]));
  const integrity = meta.dist?.integrity;
  const url = meta.dist?.attestations?.url;
  if (!url) throw fail("it has no provenance attestation");
  const attestations = await get(url, { fetchImpl });
  if (attestations.status === 404) throw new NpmProvenancePending("npm", id, "its attestation bundle is not available yet (404)", page);
  if (attestations.status !== 200) throw fail(`its attestations could not be read (${attestations.status})`);
  const fetchedProvenances = (attestations.body.attestations ?? []).filter((a) =>
    String(a?.predicateType).startsWith("https://slsa.dev/provenance/"),
  );
  if (fetchedProvenances.length === 0) throw fail("it has no SLSA provenance");
  let auditedBundles;
  try {
    auditedBundles = audit(name, version, { tarball: meta.dist?.tarball, integrity, exec });
  } catch (error) {
    throw fail(
      `npm audit signatures failed: ${
        String(error.stderr || error.stdout || error.message)
          .trim()
          .split("\n")[0]
      }`,
    );
  }
  if (!Array.isArray(auditedBundles)) {
    throw fail("npm audit signatures did not return authenticated attestation bundles");
  }
  const auditedProvenances = auditedBundles.filter((a) => String(a?.predicateType).startsWith("https://slsa.dev/provenance/"));
  if (auditedProvenances.length !== 1) {
    throw fail("npm audit signatures did not authenticate a single SLSA provenance bundle");
  }
  const provenance = auditedProvenances[0];
  const auditedBundleHash = canonicalBundleSha256(provenance.bundle);
  if (!fetchedProvenances.some((a) => canonicalBundleSha256(a.bundle) === auditedBundleHash)) {
    throw fail("its audited provenance bundle differs from the fetched attestation bundle");
  }
  const raw = bundleCertificate(provenance.bundle);
  if (!raw) throw fail("its provenance has no signing certificate");
  const identities = new X509Certificate(Buffer.from(raw, "base64")).subjectAltName ?? "";
  const uris = identities
    .split(/,\s*/)
    .filter((entry) => entry.startsWith("URI:"))
    .map((entry) => entry.slice(4));
  const allowedWorkflows = [
    `https://github.com/${repo}/.github/workflows/release.yml@refs/heads/main`,
    `https://github.com/${repo}/.github/workflows/release.yml@refs/tags/v${version}`,
  ];
  if (!uris.some((u) => allowedWorkflows.includes(u)))
    throw fail(`its provenance was signed for ${uris.join(", ") || "no workflow"}, not ${allowedWorkflows.join(" or ")}`);
  const statement = JSON.parse(Buffer.from(provenance.bundle.dsseEnvelope?.payload ?? "", "base64").toString("utf8") || "{}");
  const subjects = Array.isArray(statement.subject) ? statement.subject : [];
  const purl = `pkg:npm/${name.replace(/^@/, "%40")}@${version}`;
  const matchingSubjects = subjects.filter((s) => s?.name === purl);
  if (matchingSubjects.length === 0) {
    throw fail(
      `its provenance is for ${
        subjects
          .map((s) => s?.name)
          .filter(Boolean)
          .join(", ") || "nothing"
      }, not ${purl}`,
    );
  }
  const expected = integrity?.startsWith("sha512-") ? Buffer.from(integrity.slice(7), "base64").toString("hex") : null;
  if (!expected || !matchingSubjects.every((s) => s?.digest?.sha512 === expected)) {
    throw fail("its provenance does not cover the tarball npm serves");
  }
  const validatedSha512 = matchingSubjects[0].digest.sha512;
  const sourceUriRe = new RegExp(
    `^(?:git\\+)?https://github\\.com/${repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\.git)?(?:@.+)?$`,
    "i",
  );
  const repoDeps = (statement.predicate?.buildDefinition?.resolvedDependencies ?? []).filter((d) => sourceUriRe.test(String(d?.uri ?? "")));
  const repoCommits = [...new Set(repoDeps.map((d) => d?.digest?.gitCommit).filter(isSha))];
  if (repoCommits.length !== 1 || repoDeps.some((d) => !isSha(d?.digest?.gitCommit))) {
    throw fail("its provenance names no verified source commit for this repository");
  }
  const runCommit = repoCommits[0];
  return {
    note: `${id} on npm carries provenance from ${repo} release.yml (run commit ${runCommit})`,
    runCommit,
    sha512: validatedSha512,
    tarballUrl: meta.dist?.tarball,
  };
};

const gitIn =
  (cwd) =>
  (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const repositoryRoot = resolve(fileURLToPath(import.meta.url), "../../..");

// verifyNpm, plus the commit the version was built from: the release commit (workspace.mjs releaseCommit) at the run
// commit its provenance names, which must be in this repository's history (fetch-depth: 0).
export const npmSource = async (name, version, { git = gitIn(repositoryRoot), ...options } = {}) => {
  const verified = await verifyNpm(name, version, options);
  try {
    return { ...verified, source: standaloneReleaseCommit(git, verified.runCommit, version) };
  } catch (error) {
    throw new NotVerified(
      "npm",
      `${name}@${version}`,
      `its provenance names the run commit ${verified.runCommit}, and no release commit of this repository is found from it (${String(error.message).split("\n")[0]})`,
      `https://www.npmjs.com/package/${name}/v/${version}`,
    );
  }
};

// For JSR (release-js.yml): is name@version on npm, verified as ours and built from the package code checked out here
// (`dir` the same at its source commit and at HEAD)? Not on npm: published=false. On npm but not ours, or built from
// other code: NotVerified.
export const checkNpm = async (
  { version, name, dir, repo = REPOSITORY, ref = "HEAD", "out-tgz": outTgz },
  { git = gitIn(repositoryRoot), exec = run, fetchImpl = fetch, writeOut = writeFileSync, ...options } = {},
) => {
  assertVersion(version, "semver");
  if (!name) throw new Error("checkNpm needs --name");
  if (repo === REPOSITORY && !dir) throw new Error("checkNpm needs --dir for local repository verification");
  const page = `https://www.npmjs.com/package/${name}/v/${version}`;
  try {
    exec("npm", ["view", `${name}@${version}`, "version"]);
  } catch (error) {
    if (String(error.stderr ?? error.message).includes("E404")) return { published: false, note: `${name}@${version} is not on npm` };
    throw error;
  }
  let source;
  let note;
  let sha512;
  let tarballUrl;
  if (repo === REPOSITORY) {
    ({ source, note, sha512, tarballUrl } = await npmSource(name, version, { git, exec, fetchImpl, ...options }));
    if (git("diff", "--name-only", source, ref, "--", dir) !== "") {
      throw new NotVerified(
        "npm",
        `${name}@${version}`,
        `it was built from ${source}, and ${dir} differs between that commit and ${ref}`,
        page,
      );
    }
  } else {
    const verified = await verifyNpm(name, version, { repo, fetchImpl, exec, ...options });
    const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
    const ghHeaders = {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    };
    const tagRes = await get(`https://api.github.com/repos/${repo}/git/ref/tags/${encodeURIComponent(`v${version}`)}`, {
      headers: ghHeaders,
      fetchImpl,
    });
    if (tagRes.status !== 200)
      throw new NotVerified("npm", `${name}@${version}`, `GitHub tag v${version} on ${repo} could not be read (${tagRes.status})`, page);
    let obj = tagRes.body?.object;
    for (let depth = 0; obj?.type === "tag" && depth < 8; depth++) {
      const tagObj = await get(`https://api.github.com/repos/${repo}/git/tags/${obj.sha}`, { headers: ghHeaders, fetchImpl });
      if (tagObj.status !== 200)
        throw new NotVerified(
          "npm",
          `${name}@${version}`,
          `GitHub tag object ${obj.sha} on ${repo} could not be read (${tagObj.status})`,
          page,
        );
      obj = tagObj.body?.object;
    }
    if (obj?.type !== "commit" || obj.sha?.toLowerCase() !== verified.runCommit.toLowerCase()) {
      throw new NotVerified(
        "npm",
        `${name}@${version}`,
        `tag v${version} on ${repo} points to ${obj?.sha ?? "none"}, not provenance commit ${verified.runCommit}`,
        page,
      );
    }
    source = verified.runCommit;
    note = `${verified.note} (matches ${repo} tag v${version})`;
    sha512 = verified.sha512;
    tarballUrl = verified.tarballUrl;
  }
  if (outTgz) {
    if (typeof tarballUrl !== "string" || !tarballUrl.startsWith("https://")) {
      throw new NotVerified("npm", `${name}@${version}`, "missing HTTPS dist.tarball URL in verified npm metadata", page);
    }
    const downloaded = await get(tarballUrl, { fetchImpl, json: false });
    if (downloaded.status !== 200 || !downloaded.body) {
      throw new Error(`npm tarball download answered ${downloaded.status} for ${name}@${version}`);
    }
    const actualSha512 = createHash("sha512").update(downloaded.body).digest("hex");
    if (actualSha512 !== sha512) {
      throw new NotVerified(
        "npm",
        `${name}@${version}`,
        `downloaded tarball SHA-512 ${actualSha512} differs from provenance subject SHA-512 ${sha512}`,
        page,
      );
    }
    mkdirSync(dirname(outTgz), { recursive: true });
    writeOut(outTgz, downloaded.body);
  }
  return { published: true, sha512, note: `${note}; built from ${source}, the same ${dir} as ${ref}` };
};

// CLI -----------------------------------------------------------------------------------------------------------------

const parseOptions = (args) => {
  const options = {};
  for (let i = 0; i < args.length; ) {
    if (args[i] === "--require-published") {
      options.requirePublished = true;
      i += 1;
      continue;
    }
    if (!args[i].startsWith("--") || args[i + 1] === undefined) throw new Error(`bad option ${args[i]}`);
    options[args[i].slice(2)] = args[i + 1];
    i += 2;
  }
  return options;
};

const checks = {
  pypi: checkPypi,
  crates: checkCrates,
  rubygems: checkRubygems,
  hex: checkHex,
  maven: checkMaven,
  nuget: checkNuget,
  go: checkGo,
  jsr: checkJsr,
  packagist: checkPackagist,
  npm: checkNpm,
};

export const checkRegistry = async ([registry, ...args], check = checks[registry]) => {
  if (!check) throw new Error(`usage: registry.mjs ${Object.keys(checks).join("|")} --version V ...`);
  const options = parseOptions(args);
  for (const key of [
    "dist",
    "crate",
    "gem",
    "tarball",
    "dir",
    "out-crate",
    "out-wheel",
    "out-gem",
    "out-jar",
    "out-m2",
    "out-meta",
    "out-nupkg",
    "out-tarball",
    "out-tgz",
  ])
    if (options[key]) options[key] = resolve(options[key]);
  // --wait <seconds>: check again every 30 seconds until the version is listed; fail when it is not by then.
  const wait = Number(options.wait ?? 0);
  delete options.wait;
  const requirePublished = Boolean(options.requirePublished);
  const waitForBundle = registry === "npm" && options.requirePublished === true && Number.isFinite(wait) && wait > 0;
  delete options.requirePublished;
  const deadline = Date.now() + wait * 1000;
  const checkRelease = async () => {
    try {
      return await check(options);
    } catch (error) {
      // A listed npm version can precede its signed bundle. Only the post-publish gate may wait for that 404.
      if (waitForBundle && error instanceof NpmProvenancePending && Date.now() < deadline) {
        return { published: false, note: `${options.name}@${options.version}: waiting for npm provenance` };
      }
      throw error;
    }
  };
  let result = await checkRelease();
  while (wait > 0 && !result.published && Date.now() < deadline) {
    console.log(result.note);
    await new Promise((done) => setTimeout(done, Math.min(30_000, deadline - Date.now())));
    result = await checkRelease();
  }
  if (wait > 0 && !result.published) throw new Error(`${options.version} is still not listed on ${registry} after ${wait} seconds`);
  if (requirePublished && !result.published) {
    throw new Error(`${options.version} is not published on ${registry} (${result.note})`);
  }
  return { result, options };
};

const main = async (argv) => {
  const [registry] = argv;
  const { result, options } = await checkRegistry(argv);
  if (result.warning) annotate("warning", result.warningTitle ?? `${registry}: verified by owner`, result.warning);
  else console.log(result.note);
  // Packagist has no upload to skip (the tag in the mirror is the release), and npm is only a gate for JSR here.
  if (result.published && registry !== "packagist" && registry !== "npm") {
    annotate("notice", registry, `${options.version} is already published and verified; skipping the upload`);
  }
  setOutput("published", String(result.published));
  if (result.docs !== undefined) setOutput("docs", String(result.docs));
  if (result.sha512 !== undefined) setOutput("sha512", String(result.sha512));
  if (result.metaSha256 !== undefined) setOutput("meta_sha256", String(result.metaSha256));
  if (Array.isArray(result.missing)) setOutput("missing", result.missing.join(","));
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    annotate(
      "error",
      error instanceof NotVerified ? "Already on the registry, not verified" : `registry.mjs ${basename(process.argv[2] ?? "")}`,
      error.message,
    );
    process.exit(1);
  });
}
