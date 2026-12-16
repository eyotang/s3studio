import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { appConfig, releasePackages } from "../scripts/app-config.mjs";
import {
  syncUpdateFeed,
  verifyPublicFeed,
} from "../scripts/sync-update-feed.mjs";

const { version } = appConfig;
const tag = `v${version}`;
const file = "s3studio/latest.json";
const newer = `${Number(version.split(".")[0]) + 1}.0.0`;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function fixture(edit = () => {}) {
  const release = {
    tag_name: tag,
    draft: false,
    prerelease: false,
    published_at: "2026-01-02T03:04:05Z",
    assets: [],
  };
  function asset(name, bytes = name) {
    const url = `https://github.com/eyotang/s3studio/releases/download/${tag}/${name}`;
    release.assets.push({
      name,
      state: "uploaded",
      size: bytes.length,
      browser_download_url: url,
      digest: `sha256:${sha256(bytes)}`,
    });
    return { url, sha256: sha256(bytes), signature: "preserve this signature" };
  }
  const manifest = { version, notes: "English / 中文", platforms: {} };
  for (const [extension, suffix, key] of releasePackages) {
    const entry = asset(`S3-Studio_${version}_${suffix}`);
    if (key) manifest.platforms[key] = entry;
    if (extension === ".dmg") manifest.platforms["darwin-universal"] = entry;
  }
  edit(manifest);
  const bytes = Buffer.from(JSON.stringify(manifest, null, 4) + "\n");
  asset("latest.json", bytes);
  asset("SHA256SUMS.txt");
  const checked = [];
  return {
    release,
    bytes,
    checked,
    latest: () => release,
    download: () => bytes,
    checkUrl: (url) => checked.push(url),
  };
}

function repository(t) {
  const root = mkdtempSync(path.join(tmpdir(), "s3studio-feed-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, "origin.git");
  const checkout = path.join(root, "checkout");
  const git = (...args) => execFileSync("git", args, { cwd: root });
  const remote = (...args) => git("--git-dir", origin, ...args);
  git("init", "--quiet", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.org");
  mkdirSync(path.join(root, "s3studio"));
  mkdirSync(path.join(root, "metra"));
  function commit(name, content) {
    writeFileSync(path.join(root, name), content);
    git("add", "--", name);
    git("commit", "-qm", "Other publisher", "--", name);
  }
  commit(file, JSON.stringify({ version: "0.0.1" }));
  commit("metra/latest.json", "original");
  git("clone", "-q", "--bare", ".", origin);
  git("clone", "-q", origin, checkout);
  function publish(name, content) {
    commit(name, content);
    git("push", "-q", origin, "main");
  }
  return { checkout, remote, publish };
}

test("sync preserves all bytes, including extra platforms and signatures, and is idempotent", (t) => {
  const { checkout, remote } = repository(t);
  const source = fixture();
  syncUpdateFeed(checkout, tag, source);
  assert.equal(new Set(source.checked).size, releasePackages.length);
  assert.deepEqual(remote("show", `main:${file}`), source.bytes);
  assert.equal(
    remote("diff", "--name-only", "main^", "main").toString().trim(),
    file,
  );
  const head = remote("rev-parse", "main");
  syncUpdateFeed(checkout, tag, source);
  assert.deepEqual(remote("rev-parse", "main"), head);
});

test("publisher sync requires the exact public bytes and a still-current release", async () => {
  const source = fixture();
  let reads = 0;
  source.publicManifest = async () => {
    if (++reads === 1) return Buffer.from("stale");
    return source.bytes;
  };
  await verifyPublicFeed(tag, source, [0, 0]);
  assert.equal(reads, 2);
  assert.equal(new Set(source.checked).size, releasePackages.length);
  source.publicManifest = async () =>
    Buffer.from(source.bytes.toString().trim());
  await assert.rejects(verifyPublicFeed(tag, source), /did not match/);
  source.publicManifest = async () => {
    throw new Error("HTTP 404");
  };
  await assert.rejects(verifyPublicFeed(tag, source), /did not match/);
  source.publicManifest = async () => {
    source.release.tag_name = `v${newer}`;
    return source.bytes;
  };
  await assert.rejects(
    verifyPublicFeed(tag, source),
    /latest published stable/,
  );
  const draft = fixture();
  draft.release.draft = true;
  await assert.rejects(verifyPublicFeed(tag, draft), /latest published stable/);
  await assert.rejects(verifyPublicFeed("v0.0.1", fixture()), /tag mismatch/);
});

test("only a public stable release with matching downloadable assets may update the feed", (t) => {
  const { checkout, remote } = repository(t);
  const head = remote("rev-parse", "main");
  const sync = (source) => syncUpdateFeed(checkout, tag, source);
  assert.throws(
    () => syncUpdateFeed(checkout, "v0.0.1", fixture()),
    /tag mismatch/,
  );
  for (const change of [
    { draft: true },
    { prerelease: true },
    { published_at: null },
    { tag_name: `v${newer}` },
  ]) {
    const source = fixture();
    Object.assign(source.release, change);
    assert.throws(() => sync(source), /latest published stable/);
  }
  const missing = fixture();
  missing.release.assets[0].state = "starter";
  assert.throws(() => sync(missing), /invalid release asset/);
  const corrupt = fixture();
  corrupt.bytes[0] ^= 1;
  assert.throws(() => sync(corrupt), /SHA-256 mismatch/);
  const invalid = (edit, message) =>
    assert.throws(() => sync(fixture(edit)), message);
  invalid((m) => (m.version = newer), /does not match/);
  invalid(
    (m) => delete m.platforms["windows-x86_64-msi"],
    /incorrect installer/,
  );
  invalid((m) => {
    m.platforms["darwin-universal"].sha256 = "0".repeat(64);
  }, /SHA-256/);
  invalid((m) => {
    m.platforms["darwin-universal"].url = "https://example.org/wrong";
  }, /Invalid installer URL/);
  const offline = fixture();
  offline.checkUrl = () => {
    throw new Error("HTTP 404");
  };
  assert.throws(() => sync(offline), /404/);
  assert.deepEqual(remote("rev-parse", "main"), head);
});

test("a superseded release cannot push after verification", (t) => {
  const { checkout, remote } = repository(t);
  const source = fixture();
  const head = remote("rev-parse", "main");
  source.checkUrl = () => {
    source.release.tag_name = `v${newer}`;
  };
  assert.throws(
    () => syncUpdateFeed(checkout, tag, source),
    /latest published stable/,
  );
  assert.deepEqual(remote("rev-parse", "main"), head);
});

for (const downgrade of [false, true]) {
  test(
    downgrade
      ? "a competing newer feed prevents rollback"
      : "a racing Metra update survives the retry",
    (t) => {
      const { checkout, remote, publish } = repository(t);
      const source = fixture();
      let reads = 0;
      source.latest = () => {
        if (++reads === 2) {
          if (downgrade) publish(file, JSON.stringify({ version: newer }));
          else publish("metra/latest.json", "updated");
        }
        return source.release;
      };
      if (downgrade) {
        assert.throws(() => syncUpdateFeed(checkout, tag, source), /downgrade/);
        assert.equal(JSON.parse(remote("show", `main:${file}`)).version, newer);
      } else {
        syncUpdateFeed(checkout, tag, source);
        assert.deepEqual(remote("show", `main:${file}`), source.bytes);
        assert.equal(
          remote("show", "main:metra/latest.json").toString(),
          "updated",
        );
      }
    },
  );
}

test("persistent push conflicts fail visibly and a clean retry recovers", (t) => {
  const { checkout, remote, publish } = repository(t);
  const source = fixture();
  let reads = 0;
  source.latest = () => {
    if (++reads > 1) publish("metra/latest.json", String(reads));
    return source.release;
  };
  assert.throws(() => syncUpdateFeed(checkout, tag, source), /git push/);
  assert.equal(reads, 4);
  assert.equal(JSON.parse(remote("show", `main:${file}`)).version, "0.0.1");
  syncUpdateFeed(checkout, tag, fixture());
  assert.deepEqual(remote("show", `main:${file}`), source.bytes);
  assert.equal(remote("show", "main:metra/latest.json").toString(), "4");
});
