import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  appConfig,
  checkApplicationVersions,
  releasePackages,
} from "./app-config.mjs";

const repo = "eyotang/s3studio";
const target = "s3studio/latest.json";
const publicUrl = `https://app-update.bensetang.workers.dev/${target}`;
const { version } = appConfig;
const tag = `v${version}`;

const github = {
  publicManifest: async () => {
    const response = await fetch(publicUrl, {
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  },
  latest: () =>
    JSON.parse(execFileSync("gh", ["api", `repos/${repo}/releases/latest`])),
  download: () =>
    execFileSync("gh", [
      "release",
      "download",
      tag,
      "--repo",
      repo,
      "--pattern",
      "latest.json",
      "--output",
      "-",
    ]),
  checkUrl: (url) =>
    execFileSync("curl", [
      "--fail",
      "--silent",
      "--show-error",
      "--head",
      "--location",
      "--proto",
      "=https",
      "--retry",
      "2",
      "--max-time",
      "30",
      "--output",
      "/dev/null",
      url,
    ]),
};

function stableVersion(value) {
  if (
    typeof value !== "string" ||
    !/^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(value)
  )
    throw new Error("Expected a stable major.minor.patch version");
  return value;
}

function publishedRelease(source) {
  const release = source.latest();
  if (
    release.tag_name !== tag ||
    release.draft !== false ||
    release.prerelease !== false ||
    !release.published_at
  )
    throw new Error(
      `Expected ${tag} to be the latest published stable release, got ${release.tag_name}`,
    );
  return release;
}

function verifyManifest(release, bytes) {
  const base = `https://github.com/${repo}/releases/download/${tag}/`;
  function asset(name) {
    const file = release.assets.find((entry) => entry.name === name);
    if (
      file?.state !== "uploaded" ||
      !(file.size > 0) ||
      file.browser_download_url !== base + name ||
      !/^sha256:[a-f0-9]{64}$/.test(file.digest)
    )
      throw new Error(`Missing or invalid release asset: ${name}`);
    return file;
  }

  const manifest = asset("latest.json");
  if (
    bytes.length !== manifest.size ||
    bytes.length > 128 * 1024 ||
    manifest.digest !==
      `sha256:${createHash("sha256").update(bytes).digest("hex")}`
  )
    throw new Error("latest.json size or SHA-256 mismatch");
  const data = JSON.parse(bytes);
  if (data.version !== version || !data.platforms)
    throw new Error(`latest.json does not match ${tag}`);

  asset("SHA256SUMS.txt");
  const urls = new Set();
  for (const [, suffix, key] of releasePackages) {
    const file = asset(`S3-Studio_${version}_${suffix}`);
    urls.add(file.browser_download_url);
    if (key && data.platforms[key]?.url !== file.browser_download_url)
      throw new Error(`Missing or incorrect installer for ${key}`);
  }
  // Validate any additional platforms too. Always publish the original bytes.
  for (const [key, entry] of Object.entries(data.platforms)) {
    if (
      typeof entry?.url !== "string" ||
      !entry.url.startsWith(`${base}S3-Studio_${version}_`) ||
      typeof entry.sha256 !== "string"
    )
      throw new Error(`Invalid installer URL or SHA-256 for ${key}`);
    const file = asset(entry.url.slice(base.length));
    if (file.digest !== `sha256:${entry.sha256}`)
      throw new Error(`Installer SHA-256 mismatch for ${key}`);
    urls.add(entry.url);
  }
  return urls;
}

function verifiedManifest(ref, source) {
  if (ref !== `v${stableVersion(version)}`)
    throw new Error("Release tag mismatch");
  const release = publishedRelease(source);
  const bytes = source.download();
  for (const url of verifyManifest(release, bytes)) source.checkUrl(url);
  return bytes;
}

export async function verifyPublicFeed(ref, source = github, waits = [0]) {
  const bytes = verifiedManifest(ref, source);
  for (const ms of waits) {
    await delay(ms);
    let current;
    try {
      current = await source.publicManifest();
    } catch (error) {
      console.warn(`Cannot read ${publicUrl}: ${error.message}`);
      continue;
    }
    if (bytes.equals(current)) {
      // The latest release can change while waiting for the publisher or CDN.
      verifyManifest(publishedRelease(source), bytes);
      console.log(`Verified ${publicUrl} against ${tag} latest.json`);
      return;
    }
    console.warn(`Waiting for ${publicUrl} to match ${tag} latest.json`);
  }
  throw new Error(
    `Public manifest did not match ${tag}. Check app-update main and deployment.`,
  );
}

export function syncUpdateFeed(directory, ref, source = github) {
  const bytes = verifiedManifest(ref, source);

  const git = (...args) =>
    execFileSync("git", args, { cwd: directory, stdio: "pipe" });
  const fetchMain = () =>
    git("fetch", "--quiet", "--depth=1", "origin", "refs/heads/main");
  const stat = (file) =>
    lstatSync(path.join(directory, file), { throwIfNoEntry: false });
  if (!stat(".git")) throw new Error("Expected an app-update checkout");
  for (let attempt = 1; attempt <= 3; attempt++) {
    // Another application can update main between fetch and push.
    fetchMain();
    git("switch", "--quiet", "--detach", "FETCH_HEAD");
    if (stat("s3studio")?.isSymbolicLink() || stat(target)?.isSymbolicLink())
      throw new Error(`Refusing to follow a symlink at ${target}`);
    if (stat(target)) {
      const current = git("show", `HEAD:${target}`);
      const previous = stableVersion(JSON.parse(current).version);
      if (previous.localeCompare(version, "en", { numeric: true }) > 0)
        throw new Error(`Refusing to downgrade ${previous} to ${version}`);
      if (bytes.equals(current)) {
        console.log(`${target} already matches ${tag}`);
        return;
      }
    }
    mkdirSync(path.join(directory, "s3studio"), { recursive: true });
    writeFileSync(path.join(directory, target), bytes);
    git("add", "--", target);
    git(
      "-c",
      "user.name=github-actions[bot]",
      "-c",
      "user.email=41898282+github-actions[bot]@users.noreply.github.com",
      "commit",
      "-m",
      `Update S3 Studio to ${tag}`,
      "--",
      target,
    );
    if (!git("show", `HEAD:${target}`).equals(bytes))
      throw new Error("Git changed the manifest bytes");

    verifyManifest(publishedRelease(source), bytes);
    try {
      git("push", "origin", "HEAD:refs/heads/main");
    } catch (error) {
      if (attempt === 3) throw error;
      console.warn("Push failed, retrying on the latest app-update main");
      continue;
    }
    fetchMain();
    if (!git("show", `FETCH_HEAD:${target}`).equals(bytes))
      throw new Error(`Remote ${target} does not match ${tag}`);
    console.log(`Verified ${target} on app-update main for ${tag}`);
    return;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await checkApplicationVersions();
  const ref = process.env.GITHUB_REF_NAME;
  const mode = process.argv[2];
  if (mode === "--verify-public") {
    await verifyPublicFeed(ref, github, [0, ...Array(16).fill(30000)]);
  } else if (mode) {
    syncUpdateFeed(mode, ref);
  } else {
    throw new Error(
      "Usage: sync-update-feed.mjs APP_UPDATE_CHECKOUT | --verify-public",
    );
  }
}
