import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const build = fileURLToPath(new URL("../../management/build.mjs", import.meta.url));
const markers = {
  js: ["software-preview-open", "software-list", "software-detail",
    "software-posture", "fixture-editor"],
  css: [".software-preview", ".software-preview-patch"],
};

test("actual management builds omit or include software UI, reader and CSS by profile", () => {
  const root = mkdtempSync(join(tmpdir(), "rete-management-build-"));
  try {
    for (const profile of [undefined, "synthetic"]) {
      const env = { ...process.env };
      delete env.RETE_MANAGEMENT_SOFTWARE_PROFILE;
      if (profile) env.RETE_MANAGEMENT_SOFTWARE_PROFILE = profile;
      const output = join(root, profile ?? "default");
      execFileSync(process.execPath, [build, output], { env, stdio: "pipe" });
      assert.match(readFileSync(join(output, "index.html"), "utf8"), /<script\b[^>]+src=/);
      for (const [extension, needles] of Object.entries(markers)) {
        const content = readdirSync(output, { recursive: true, encoding: "utf8" })
          .filter(file => file.endsWith("." + extension))
          .map(file => readFileSync(join(output, file), "utf8")).join("\n");
        assert.ok(content.length, extension);
        for (const needle of needles) assert.equal(content.includes(needle), !!profile, needle);
        if (extension === "js") assert.ok(content.includes("nav-clients"));
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
