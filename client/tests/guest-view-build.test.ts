import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "vite";

test("Vite emits guest view UI, transport and CSS only with explicit opt-in", async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  for (const flag of ["0", "true", "1"]) {
    const enabled = flag === "1";
    const result = await build({
      root,
      configFile: false,
      envFile: false,
      publicDir: false,
      logLevel: "silent",
      css: { postcss: { plugins: [] } },
      define: { "import.meta.env.VITE_RETE_GUEST_VIEW": JSON.stringify(flag) },
      build: {
        write: false,
        target: "es2023",
        modulePreload: false,
        rolldownOptions: { input: fileURLToPath(new URL("./browser/guest-view.html", import.meta.url)) },
      },
    });
    const files = (Array.isArray(result) ? result : [result]).flatMap(output => {
      assert.ok("output" in output);
      return output.output;
    });
    const chunks = files.filter(file => file.type === "chunk");
    const assets = files.filter(file => file.type === "asset");
    assert.ok(chunks.length > 0);
    assert.ok(assets.some(file => file.fileName.endsWith("/guest-view.html")));
    for (const path of [
      "components/GuestView.tsx", "components/GuestActionControls.tsx",
      "components/GuestSurfaceGrade.tsx", "lib/guest-view.ts", "lib/guest-view-actions.ts",
    ]) {
      assert.equal(chunks.some(chunk =>
        Object.keys(chunk.modules).some(id => id.replaceAll("\\", "/").endsWith("/src/" + path))),
      enabled, path);
    }
    const css = assets.filter(file => file.fileName.endsWith(".css")).map(file => String(file.source)).join("");
    for (const marker of [".guest-view", ".guest-surface-grade", ".guest-synthetic-pointer"]) {
      assert.equal(css.includes(marker), enabled, marker);
    }
    const js = chunks.map(chunk => chunk.code).join("");
    for (const marker of [
      "/api/guest-view", "/api/guest-view/action", "guest-basic-indicator",
      "holdGuestReply", "guest-join", "guest-refresh", "guest-leave", "guest-denied",
    ]) {
      assert.equal(js.includes(marker), enabled, marker);
    }
  }
});
