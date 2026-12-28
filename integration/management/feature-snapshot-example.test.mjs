import test from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFeatureSnapshot } from "./build-manifest.mjs";

test("reads the example feature snapshot", async () => {
  const directory = await mkdtemp(join(tmpdir(), "feature-snapshot-example-"));

  try {
    const snapshotPath = join(directory, "feature-status.json");
    await copyFile(
      new URL("./tests/feature-status.example.json", import.meta.url),
      snapshotPath,
    );

    const result = await readFeatureSnapshot(snapshotPath, {
      id: "example-client",
      generation: 1,
      os: "linux",
      version: "0.5.7",
    });

    assert.deepEqual(result, {
      profile: "controller",
      modules: {
        terminal: "permission-required",
        "core.host": "not-applicable",
      },
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
