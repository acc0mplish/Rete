import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  brandKey,
  githubOutputs,
  matrixForPlatform,
  parseBrandRegistry,
  publishMatrix,
  renderBrandAsset,
} from "./white-label-release.mjs";

function config(overrides = {}) {
  return {
    schema_version: 1,
    brand_id: "acme",
    profile: "full",
    update_channel: "stable-acme-full",
    update_asset_name: "Acme_Remote_{version}_{profile}_{brand}_{target}",
    ...overrides,
  };
}

function setup(t, files) {
  const root = mkdtempSync(join(tmpdir(), "rete-wl-release-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [rel, body] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, typeof body === "string" ? body : JSON.stringify(body));
  }
  return root;
}

test("registry derives desktop matrices for each brand and profile", (t) => {
  const root = setup(t, {
    "brands/acme/white-label.json": config(),
    "brands/acme/controller.json": config({
      profile: "controller",
      update_channel: "prerelease-acme-controller",
    }),
  });
  const entries = parseBrandRegistry(
    JSON.stringify([
      { config: "brands/acme/white-label.json", repository: "owner/acme-releases" },
      "brands/acme/controller.json",
    ]),
    { root },
  );
  assert.equal(entries.length, 2);
  assert.equal(entries[0].entry_id, "acme-full");
  assert.equal(entries[0].brand_key, "ACME");
  assert.equal(entries[0].profile, "full");
  assert.equal(entries[0].root, "brands/acme");
  assert.equal(entries[0].repository, "owner/acme-releases");
  assert.equal(entries[1].entry_id, "acme-controller");
  assert.equal(entries[1].profile, "controller");
  assert.equal(entries[1].repository, "");

  const windows = matrixForPlatform(entries, "windows");
  assert.equal(windows.include.length, 2);
  assert.equal(windows.include[0].runner, "windows-latest");
  assert.equal(windows.include[0].target, "windows-x64-setup.exe");
  const linux = matrixForPlatform(entries, "linux");
  assert.equal(linux.include.length, 4);
  assert.deepEqual(
    [...new Set(linux.include.map((row) => row.arch))].sort(),
    ["arm64", "x64"],
  );
  const macos = matrixForPlatform(entries, "macos");
  assert.equal(macos.include.length, 4);
  assert.deepEqual(
    [...new Set(macos.include.map((row) => row.tauri_target))].sort(),
    ["aarch64-apple-darwin", "x86_64-apple-darwin"],
  );
  assert.equal(publishMatrix(entries).include.length, 2);
  const outputs = githubOutputs(entries);
  assert.equal(outputs.has_white_label_brands, "true");
  assert.equal(JSON.parse(outputs.white_label_linux).include.length, 4);
});

test("empty registry produces skip outputs with placeholder matrix entries", () => {
  assert.deepEqual(parseBrandRegistry("", {}), []);
  assert.deepEqual(parseBrandRegistry("   ", {}), []);
  const outputs = githubOutputs([]);
  assert.equal(outputs.has_white_label_brands, "false");
  for (const key of ["white_label_windows", "white_label_linux", "white_label_macos", "white_label_publish"]) {
    const matrix = JSON.parse(outputs[key]);
    assert.equal(matrix.include.length, 1, key);
    assert.equal(matrix.include[0].brand, "__none__", key);
  }
});

test("registry validates brand scope, bindings and strict keys", (t) => {
  const root = setup(t, {
    "bad-agent.json": config({ profile: "agent", update_channel: "stable-acme-agent" }),
    "bad-channel.json": config({ update_channel: "stable-acme-controller" }),
    "bad-channel-extra.json": config({ update_channel: "stable-other-acme-full" }),
    "reserved.json": config({ brand_id: "rete", update_channel: "stable-rete-full" }),
    "bad-template.json": config({ update_asset_name: "Acme_{version}_{target}" }),
  });
  assert.equal(brandKey("acme-remote"), "ACME_REMOTE");
  assert.throws(() => parseBrandRegistry(JSON.stringify(["bad-agent.json"]), { root }), /full, controller/);
  assert.throws(() => parseBrandRegistry(JSON.stringify(["bad-channel.json"]), { root }), /update_channel/);
  assert.throws(() => parseBrandRegistry(JSON.stringify(["bad-channel-extra.json"]), { root }), /update_channel/);
  assert.throws(() => parseBrandRegistry(JSON.stringify(["reserved.json"]), { root }), /Reserved/);
  assert.throws(() => parseBrandRegistry(JSON.stringify(["bad-template.json"]), { root }), /\{brand\}/);
  assert.throws(() => parseBrandRegistry("not json", { root }), /JSON/);
  assert.throws(() => parseBrandRegistry("{}", { root }), /array/);
  assert.throws(
    () => parseBrandRegistry(JSON.stringify([{ config: "bad-template.json", extra: 1 }]), { root }),
    /Unknown white-label registry key/,
  );
  assert.throws(
    () => parseBrandRegistry(JSON.stringify([{ config: "bad-template.json", repository: "bad" }]), { root }),
    /repository/,
  );
  assert.throws(
    () => parseBrandRegistry(JSON.stringify(["../outside.json"]), { root }),
    /inside the repository/,
  );
  assert.throws(() => parseBrandRegistry(JSON.stringify(["missing.json"]), { root }), /not found/);

  // Duplicate brand/profile entries are rejected.
  const root2 = setup(t, {
    "a.json": config(),
    "b.json": config(),
  });
  assert.throws(
    () => parseBrandRegistry(JSON.stringify(["a.json", "b.json"]), { root: root2 }),
    /Duplicate/,
  );
});

test("asset-name renders the brand template for desktop targets", (t) => {
  const root = setup(t, { "acme.json": config() });
  assert.equal(
    renderBrandAsset("acme.json", "1.2.3", "macos-arm64.dmg", { root }),
    "Acme_Remote_1.2.3_full_acme_macos-arm64.dmg",
  );
  assert.equal(
    renderBrandAsset("acme.json", "1.2.3-rc.1", "linux-x64.deb", { root }),
    "Acme_Remote_1.2.3-rc.1_full_acme_linux-x64.deb",
  );
});
