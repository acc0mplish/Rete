import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";
import { ROOM_GATE_KEYS } from "../src/lib/room-gates.ts";
import type { loadRoomCollaborationPreview } from "../src/modules/room-collaboration-entry.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const entrySource = join(root, "src/modules/room-collaboration-entry.ts");
const hostComponents = ["RoomView", "RoomConsent", "RoomControlTimeline"];
const attendeeComponents = ["RoomDisplay", "RoomPresence"];
const styles = [".room-view", ".room-consent", ".room-control-timeline", ".room-display", ".room-presence"];
const hostMarkers = ["Host room audit", "Opt in and invite three viewers", "Room recording consent"];
const gates = {
  includedInBuild: true, enabled: true, organizationAllows: true,
  entitled: true, supportsViewOnly: true,
};

async function buildPreview(flag: string | undefined, cacheDir: string) {
  const result = await build({
    root, configFile: false, envFile: false, publicDir: false, cacheDir, logLevel: "silent",
    define: { "import.meta.env.VITE_RETE_ROOM_COLLABORATION_SYNTHETIC": JSON.stringify(flag) ?? "undefined" },
    css: { postcss: { plugins: [] } },
    oxc: { jsx: { runtime: "automatic" } },
    build: {
      write: false, target: "es2023", minify: false, sourcemap: true, cssCodeSplit: true,
      lib: { entry: entrySource, formats: ["es"], fileName: "preview" },
    },
  });
  return (Array.isArray(result) ? result : [result]).flatMap(output => {
    assert.ok("output" in output);
    return output.output;
  });
}

type Emitted = Awaited<ReturnType<typeof buildPreview>>;
type Chunk = Extract<Emitted[number], { type: "chunk" }>;

function hasComponent(chunk: Chunk, name: string) {
  return chunk.moduleIds.some(id => id.replaceAll("\\", "/").endsWith(`/components/${name}.tsx`));
}

async function importPreview(directory: string, files: readonly Chunk[], entry: Chunk) {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "package.json"), '{"type":"module"}');
  for (const chunk of files) {
    const path = join(directory, chunk.fileName);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, chunk.code);
  }
  const module: { loadRoomCollaborationPreview: typeof loadRoomCollaborationPreview } =
    await import(pathToFileURL(join(directory, entry.fileName)).href);
  return module.loadRoomCollaborationPreview;
}

test("Vite emits room preview code, styles and maps only for explicit opt-in", async () => {
  const temp = await mkdtemp(join(tmpdir(), "rete-room-collaboration-"));
  try {
    for (const flag of [undefined, "0", "1"]) {
      const files = await buildPreview(flag, join(temp, "cache"));
      const chunks = files.filter(file => file.type === "chunk");
      const entry = chunks.find(chunk => chunk.isEntry);
      assert.ok(entry?.exports.includes("loadRoomCollaborationPreview"));
      const css = files.filter(file => file.type === "asset" && file.fileName.endsWith(".css"));
      const maps = [...chunks.map(chunk => JSON.stringify(chunk.map ?? null)), ...files.flatMap(file =>
        file.type === "asset" && file.fileName.endsWith(".map") ? [String(file.source)] : [])];
      const mappedSources = chunks.flatMap(chunk => chunk.map?.sources ?? []);
      assert.ok(entry.map);

      for (const component of [...hostComponents, ...attendeeComponents]) {
        assert.equal(chunks.some(chunk => hasComponent(chunk, component)), flag === "1", component);
        assert.equal(mappedSources.some(source => source?.replaceAll("\\", "/").endsWith(`/${component}.tsx`)),
          flag === "1", component);
      }
      for (const style of styles) {
        assert.equal(css.some(file => String(file.source).includes(style)), flag === "1", style);
      }
      for (const marker of hostMarkers) {
        assert.equal(chunks.some(chunk => chunk.code.includes(marker)), flag === "1", marker);
        assert.equal(maps.some(map => map.includes(marker)), flag === "1", marker);
      }

      if (flag !== "1") {
        assert.deepEqual(chunks, [entry]);
        assert.deepEqual(entry.imports, []);
        assert.deepEqual(entry.dynamicImports, []);
        assert.deepEqual(css, []);
        assert.deepEqual(entry.moduleIds.map(id => id.replaceAll("\\", "/")), [entrySource.replaceAll("\\", "/")]);
        assert.ok(!mappedSources.some(source => source?.replaceAll("\\", "/").endsWith("/room-gates.ts")));
        const load = await importPreview(join(temp, String(flag)), [entry], entry);
        assert.equal(await load(() => assert.fail("excluded preview read runtime access")), null);
        continue;
      }

      const byName = new Map(chunks.map(chunk => [chunk.fileName, chunk]));
      function visit(names: readonly string[], includeDynamic = true, visited = new Set<Chunk>()) {
        for (const name of names) {
          const chunk = byName.get(name);
          assert.ok(chunk, name);
          if (visited.has(chunk)) continue;
          visited.add(chunk);
          visit(includeDynamic ? [...chunk.imports, ...chunk.dynamicImports] : chunk.imports, includeDynamic, visited);
        }
        return visited;
      }
      assert.equal(visit([entry.fileName]).size, chunks.length);
      const staticGraph = visit([entry.fileName], false);
      const gateSource = join(root, "src/lib/room-gates.ts").replaceAll("\\", "/");
      for (const chunk of staticGraph) {
        assert.equal(chunk.viteMetadata?.importedCss.size ?? 0, 0, chunk.fileName);
        if (chunk !== entry) assert.deepEqual(chunk.dynamicImports, [], chunk.fileName);
        assert.ok(chunk.moduleIds.length > 0, chunk.fileName);
        for (const id of chunk.moduleIds) {
          const source = id.replace(/^\0/, "").replaceAll("\\", "/");
          assert.ok(source === gateSource || source === "rolldown/runtime.js" ||
            (chunk === entry && source === entrySource.replaceAll("\\", "/")), id);
        }
      }
      // Rolldown can put a component behind an empty dynamic entry facade.
      const hostRoots = hostComponents.flatMap(component => {
        const roots = entry.dynamicImports.filter(name =>
          [...visit([name], false)].some(chunk => hasComponent(chunk, component)));
        assert.equal(roots.length, 1, component);
        return roots;
      });
      assert.equal(new Set(hostRoots).size, hostComponents.length);
      const attendeeGraph = [...visit(entry.dynamicImports.filter(name => !hostRoots.includes(name)))];
      for (const name of attendeeComponents) assert.ok(attendeeGraph.some(chunk => hasComponent(chunk, name)), name);
      for (const chunk of attendeeGraph) {
        assert.ok(hostComponents.every(component => !hasComponent(chunk, component)));
        assert.ok(hostMarkers.every(marker => !chunk.code.includes(marker)));
      }
      const cssFor = (graph: Iterable<Chunk>) => {
        const names = new Set([...graph].flatMap(chunk => [...(chunk.viteMetadata?.importedCss ?? [])]));
        return css.filter(file => names.has(file.fileName)).map(file => String(file.source)).join("\n");
      };
      const attendeeCss = cssFor(attendeeGraph);
      const hostCss = cssFor(visit(hostRoots));
      for (const style of styles.slice(0, hostComponents.length)) {
        assert.ok(hostCss.includes(style), style);
        assert.ok(!attendeeCss.includes(style), style);
      }
      for (const style of styles.slice(hostComponents.length)) {
        assert.ok(attendeeCss.includes(style), style);
      }

      const deniedLoad = await importPreview(join(temp, "denied"), [...staticGraph], entry);
      const attendeeOnly = await importPreview(join(temp, "attendee"), [...new Set([...staticGraph, ...attendeeGraph])], entry);
      const load = await importPreview(join(temp, "full"), chunks, entry);
      const host = { role: "host", gates } as const;
      const attendee = { role: "attendee", gates } as const;
      for (const access of [host, attendee]) {
        for (const key of ROOM_GATE_KEYS) {
          const denied = { ...access, gates: { ...gates, [key]: false } };
          const missing: Partial<typeof gates> = { ...gates };
          delete missing[key];
          assert.equal(await deniedLoad(() => denied), null, `${access.role}: false ${key}`);
          assert.equal(await deniedLoad(() => ({ ...access, gates: missing as typeof gates })), null,
            `${access.role}: missing ${key}`);
        }
      }
      assert.equal(await deniedLoad(() => undefined), null);
      assert.equal(await deniedLoad(() => ({ ...host, role: "viewer" }) as unknown as typeof host), null);

      for (const [before, after] of [
        [host, attendee], [attendee, host], [host, undefined], [attendee, undefined],
        ...ROOM_GATE_KEYS.flatMap(key => [host, attendee].map(access =>
          [access, { ...access, gates: { ...gates, [key]: false } }] as const)),
      ] as const) {
        let current = before as typeof host | typeof attendee | undefined;
        const pending = load(() => current);
        current = after;
        assert.equal(await pending, null);
      }

      const hostPreview = await load(() => host);
      assert.ok(hostPreview?.role === "host");
      assert.deepEqual(Object.keys(hostPreview).sort(), [...hostComponents, "RoomPresence", "role"].sort());
      const attendeePreview = await attendeeOnly(() => attendee);
      assert.ok(attendeePreview?.role === "attendee");
      assert.deepEqual(Object.keys(attendeePreview).sort(), ["RoomDisplay", "RoomPresence", "role"]);
      type PresenceProps = Parameters<typeof attendeePreview.RoomPresence>[0];
      assert.equal(attendeePreview.RoomPresence({ perspective: "host" } as unknown as PresenceProps), null);
      const perspective = { viewer: 1, generation: 1, scope: "view-only" } as const;
      const element = attendeePreview.RoomPresence({
        perspective, hostSnapshot: () => assert.fail("host snapshot"), onErase: () => assert.fail("erase"),
      } as PresenceProps);
      assert.ok(element);
      assert.equal(element.props.perspective, perspective);
      assert.equal(element.props.hostSnapshot, undefined);
      assert.equal(element.props.onErase, undefined);
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
