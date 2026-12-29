import assert from "node:assert/strict";
import { test } from "node:test";
import { collectTerminalFixture, launchTerminalFixture, splitTerminalSample } from "./terminal-stream-fixture.mjs";

const kittyEnv = { TERM: "xterm-kitty" };
const confirmKitty = "--confirm-kitty";

for (const [protocol, term] of [["kitty", "xterm-kitty"], ["sixel", "mlterm"]]) {
  test(`local ${protocol} sender stdout feeds receiver stdin`, async () => {
    const confirmation = `--confirm-${protocol}`;
    const producer = launchTerminalFixture(["--send", confirmation], { TERM: term });
    const receiver = launchTerminalFixture(["--receive", confirmation], { TERM: term });
    const received = collectTerminalFixture(receiver);
    producer.child.stdin.end();
    producer.child.stdout.pipe(receiver.child.stdin);
    const [sent, result] = await Promise.all([producer.closed, received]);
    assert.deepEqual(sent, { status: 0, signal: null, stderr: "" });
    assert.equal(result.status, 0);
    assert.equal(result.signal, null);
    assert.equal(result.stderr, "");
    assert.ok(!result.stdout.includes(0x1b), "Receipt contains a terminal escape");
    assert.deepEqual(JSON.parse(result.stdout.toString("utf8")), {
      ok: true, protocol, generation: 2, width: 32, height: 18, stale: 1,
    });
  });
}

test("both processes require explicit confirmation and a known direct route", async () => {
  for (const mode of ["--send", "--receive"]) {
    for (const [args, env, status, diagnostic] of [
      [[mode], kittyEnv, 2, /^Usage:/],
      [[mode, confirmKitty], { TERM: "xterm-256color" }, 1, /^unsupported\n$/],
      [[mode, confirmKitty], { ...kittyEnv, TMUX: "fixture" }, 1, /^multiplexed\n$/],
    ] as const) {
      const fixture = launchTerminalFixture(args, env);
      fixture.child.stdin.end();
      const result = await collectTerminalFixture(fixture);
      assert.equal(result.status, status);
      assert.equal(result.signal, null);
      assert.equal(result.stdout.length, 0);
      assert.match(result.stderr, diagnostic);
      assert.doesNotMatch(result.stderr, /\x1b/);
    }
  }
});

test("receiver distinguishes pipe interruption, partial frames, and protocol mismatch", async () => {
  const producer = launchTerminalFixture(["--send", confirmKitty], kittyEnv);
  producer.child.stdin.end();
  const emitted = await collectTerminalFixture(producer);
  assert.equal(emitted.status, 0);
  const [window, frame, , , , end] = splitTerminalSample(emitted.stdout);
  const abort = Buffer.from(end);
  abort[0] = 4;
  const wrongProtocol = Buffer.from(window);
  wrongProtocol[1] = 2;

  for (const [input, diagnostic] of [
    [Buffer.concat([window, frame]), "interrupted"],
    [Buffer.concat([window, abort]), "interrupted"],
    [Buffer.concat([window, frame.subarray(0, -1)]), "partial-frame"],
    [wrongProtocol, "protocol-mismatch"],
  ] as const) {
    const receiver = launchTerminalFixture(["--receive", confirmKitty], kittyEnv);
    const received = collectTerminalFixture(receiver);
    receiver.child.stdin.end(input);
    const result = await received;
    assert.equal(result.status, 1);
    assert.equal(result.signal, null);
    assert.equal(result.stdout.length, 0);
    assert.equal(result.stderr, `${diagnostic}\n`);
  }
});
