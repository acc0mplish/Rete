import assert from "node:assert/strict";
import { test } from "node:test";
import { runTerminalPreview } from "../scripts/terminal-preview.mjs";

function preview(args: string[], env: Record<string, string>, isTTY = true) {
  let stdout = "";
  let stderr = "";
  const status = runTerminalPreview(args, env, {
    isTTY,
    write: (text: string) => { stdout += text; },
  }, { write: (text: string) => { stderr += text; } });
  return { status, stdout, stderr };
}

const kitty = ["--preview", "--confirm-kitty"];
const sixel = ["--preview", "--confirm-sixel"];
const kittyEnv = { TERM: "xterm-kitty" };

test("Kitty preview emits only synthetic RGB24 with explicit opt-in and confirmation", () => {
  const { status, stdout, stderr } = preview(kitty, kittyEnv);
  assert.equal(status, 0);
  assert.equal(stderr, "");
  const packets = stdout.split("\x1b\\");
  assert.deepEqual(packets.map((packet) => packet.split(";")[0]), [
    "\x1b_Ga=T,t=d,f=24,s=48,v=24,q=2,m=1",
    "\x1b_Gm=0",
    "",
  ]);
  const pixels = Buffer.concat(packets.slice(0, -1).map((packet) =>
    Buffer.from(packet.split(";")[1], "base64")));
  assert.equal(pixels.length, 48 * 24 * 3);
  for (let y = 0; y < 24; y++) {
    for (let x = 0; x < 48; x++) {
      const offset = (y * 48 + x) * 3;
      assert.deepEqual([...pixels.subarray(offset, offset + 3)], [
        x < 24 ? 255 : 0, y < 12 ? 255 : 0, (x < 24) === (y < 12) ? 255 : 0,
      ]);
    }
  }
});

test("Sixel preview uses the confirmed protocol on a known terminal", () => {
  const result = preview(sixel, { TERM: "mlterm" });
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /^\x1bP0;1;0q"1;1;48;24[#$;!\-?-~0-9]+\x1b\\$/);
});

test("Preview rejects unknown flags, missing opt-in, and conflicting confirmations", () => {
  const injected = "\x1b]52;injected\x07";
  for (const args of [[], ["--preview"], ["--confirm-kitty"], [...kitty, "--confirm-sixel"], [...kitty, injected]]) {
    const result = preview(args, kittyEnv);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.doesNotMatch(result.stderr, /\x1b|injected/);
  }
});

test("Preview diagnoses redirected, unknown, and multiplexed terminals without control bytes", () => {
  for (const result of [
    preview(kitty, kittyEnv, false),
    preview(kitty, {}),
    preview(kitty, { TERM: "\x1b]injected" }),
    preview(sixel, { TERM: "xterm-256color" }),
    preview(kitty, { ...kittyEnv, TMUX: "/tmp/tmux" }),
    preview(kitty, { TERM: "screen-256color" }),
    preview(kitty, { ...kittyEnv, ZELLIJ: "0" }),
  ]) {
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /TTY support|multiplexer/);
    assert.doesNotMatch(result.stderr, /\x1b|injected/);
  }
  const localized = preview([...kitty, "--ko"], { ...kittyEnv, STY: "session" });
  assert.match(localized.stderr, /멀티플렉서/);
});
