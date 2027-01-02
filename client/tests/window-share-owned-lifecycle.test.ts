import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const captureDir = new URL("../src-tauri/src/host/capture/", import.meta.url);
const include = /\binclude!\s*\(\s*"window\/owned_lifecycle\.rs"\s*\)\s*;/;
const fixturePath = "window/owned_lifecycle.rs";

function source(path: string): string {
  return readFileSync(new URL(path, captureDir), "utf8").replace(/^\s*\/\/[^\n]*/gm, "");
}

type Block = { start: number; end: number };

function blockAt(text: string, from: number): Block | null {
  const open = text.indexOf("{", from);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const char = text[i];
    const next = text[i + 1];
    if (char === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (char === "/" && next === "*") {
      const close = text.indexOf("*/", i + 2);
      if (close < 0) return null;
      i = close + 1;
      continue;
    }
    if (char === '"') {
      i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === "\\") i++;
        i++;
      }
      continue;
    }
    if (char === "'" && next === "\\") {
      i++;
      while (i < text.length && text[i] !== "'") {
        if (text[i] === "\\") i++;
        i++;
      }
      continue;
    }
    if (char === "'" && text[i + 2] === "'") {
      i += 2;
      continue;
    }
    if (char === "{") depth++;
    else if (char === "}") {
      depth--;
      if (depth === 0) return { start: open, end: i };
    }
  }
  return null;
}

function find(text: string, pattern: RegExp, from = 0): number {
  const index = text.slice(from).search(pattern);
  return index < 0 ? -1 : from + index;
}

function functionBody(text: string, name: string): { signature: string; body: string } {
  const declaration = new RegExp(`\\bfn\\s+${name}\\b`).exec(text);
  assert.ok(declaration, `expected fn ${name}`);
  const block = blockAt(text, declaration.index + declaration[0].length);
  assert.ok(block, `expected body for fn ${name}`);
  return {
    signature: text.slice(declaration.index, block.start),
    body: text.slice(block.start + 1, block.end),
  };
}

function depthAt(text: string, position: number): number {
  let depth = 0;
  for (let i = 0; i < position; i++) {
    const char = text[i];
    const next = text[i + 1];
    if (char === "/" && next === "/") {
      while (i < position && text[i] !== "\n") i++;
      continue;
    }
    if (char === "/" && next === "*") {
      const close = text.indexOf("*/", i + 2);
      if (close < 0 || close >= position) break;
      i = close + 1;
      continue;
    }
    if (char === '"') {
      i++;
      while (i < position && text[i] !== '"') {
        if (text[i] === "\\") i++;
        i++;
      }
      continue;
    }
    if (char === "'" && next === "\\") {
      i++;
      while (i < position && text[i] !== "'") {
        if (text[i] === "\\") i++;
        i++;
      }
      continue;
    }
    if (char === "'" && text[i + 2] === "'") {
      i += 2;
      continue;
    }
    if (char === "{") depth++;
    else if (char === "}") depth--;
  }
  return depth;
}

function literalPanics(fixture: string, labels: readonly string[]): { label: string; index: number }[] {
  const found: { label: string; index: number }[] = [];
  for (const label of labels) {
    const matches = [...fixture.matchAll(new RegExp(`\\bpanic![ \\t]*\\([ \\t]*"${label}"[ \\t]*\\)`, "g"))];
    assert.ok(matches.length > 0, `expected a fixed single-line literal panic! for ${label}`);
    for (const match of matches) {
      const index = match.index ?? 0;
      found.push({ label, index });
    }
  }
  const lines = new Set<number>();
  for (const entry of found) {
    const line = fixture.slice(0, entry.index).split("\n").length;
    assert.ok(!lines.has(line), `expected ${entry.label} to use a unique panic source line`);
    lines.add(line);
  }
  return found;
}

test("owned WGC lifecycle is included only as an ignored Windows unit test", () => {
  assert.match(source("mod.rs"), /#\[\s*cfg\s*\(\s*windows\s*\)\s*\]\s*(?:pub\s*\(\s*crate\s*\)\s*)?mod\s+window\s*;/);
  const parent = source("window.rs");
  // The existing inline test module is the final item in window.rs.
  const module = /#\[\s*cfg\s*\(\s*test\s*\)\s*\]\s*mod\s+tests\s*\{(?<body>[\s\S]*)\n\}\s*$/.exec(parent);
  assert.ok(module?.groups, "expected the existing cfg(test) module");
  assert.doesNotMatch(parent.slice(0, module.index), include);
  assert.match(module.groups.body, include);

  const fixture = source(fixturePath);
  const declaration = /(?<attrs>(?:#\[[^\]]*\]\s*)+)fn\s+window_capture_owned_same_title_lifecycle\s*\(\s*\)/.exec(fixture);
  assert.ok(declaration?.groups, "expected the attributed lifecycle test");
  assert.match(declaration.groups.attrs, /#\[\s*test\s*\]/);
  assert.match(declaration.groups.attrs, /#\[\s*ignore\s*=\s*"\s*[^"\s][^"]*"\s*\]/);
});

test("owned WGC lifecycle checks lab prerequisites before creating fixture windows", () => {
  const fixture = source(fixturePath);
  const start = fixture.search(/\bfn\s+window_capture_owned_same_title_lifecycle\b/);
  assert.ok(start >= 0, "expected the lifecycle test");
  const body = fixture.slice(start);
  const create = body.search(/\bTestWindow\s*::\s*new\s*\(/);
  assert.ok(create >= 0, "expected same-process TestWindow creation");
  const beforeWindows = body.slice(0, create);
  const optIn = /\bassert!\s*\(\s*[^;]*?\b(?:var|var_os)\s*\(\s*"RETE_OWNED_WGC_LAB"\s*\)[^;]*?==\s*(?:Some\s*\(\s*(?:OsStr\s*::\s*new\s*\(\s*)?)?"synthetic-v1"/;
  assert.match(beforeWindows, optIn, "expected exact lab opt-in before window creation");
  assert.match(beforeWindows, /\bsupported\s*\(\s*\)/);
  assert.match(beforeWindows, /\bdesktop\s*::\s*user_desktop\s*\(\s*\)/);
  assert.match(beforeWindows, /!\s*(?:[\w]+\s*::\s*)*is_agent\s*\(\s*\)/);
});

test("owned WGC lifecycle preflights the D3D capture stack before creating fixture windows", () => {
  const fixture = source(fixturePath);
  const start = fixture.search(/\bfn\s+window_capture_owned_same_title_lifecycle\b/);
  assert.ok(start >= 0, "expected the lifecycle test");
  const body = fixture.slice(start);
  const create = body.search(/\bTestWindow\s*::\s*new\s*\(/);
  assert.ok(create >= 0, "expected same-process TestWindow creation");
  const before = body.slice(0, create);

  const positions = {
    optIn: find(
      before,
      /\bassert!\s*\(\s*[^;]*?\b(?:var|var_os)\s*\(\s*"RETE_OWNED_WGC_LAB"\s*\)[^;]*?==\s*(?:Some\s*\(\s*(?:OsStr\s*::\s*new\s*\(\s*)?)?"synthetic-v1"/,
    ),
    supported: find(before, /\bsupported\s*\(\s*\)/),
    desktop: find(before, /\bdesktop\s*::\s*user_desktop\s*\(\s*\)/),
    userGuard: find(before, /!\s*(?:[\w]+\s*::\s*)*is_agent\s*\(\s*\)/),
    runtime: find(before, /\bRuntime\s*::\s*init\s*\(\s*\)/),
    source: find(before, /\bWindowSource\s*::\s*open\s*\(\s*None\s*\)/),
    dxgi: find(before, /\bIDXGIDevice\b/),
    winrt: find(before, /\bCreateDirect3D11DeviceFromDXGIDevice\b/),
    d3d: find(before, /\bIDirect3DDevice\b/),
  };
  for (const [name, index] of Object.entries(positions)) {
    assert.ok(index >= 0, `expected D3D preflight element ${name}`);
  }
  for (const name of ["optIn", "supported", "desktop"] as const) {
    assert.ok(positions[name] < positions.runtime, `expected ${name} before the D3D preflight`);
  }
  assert.ok(
    positions.runtime < positions.source &&
      positions.source < positions.dxgi &&
      positions.dxgi < positions.winrt &&
      positions.winrt < positions.d3d,
    "expected Runtime::init, WindowSource::open(None), IDXGIDevice, CreateDirect3D11DeviceFromDXGIDevice and IDirect3DDevice in order",
  );
  const dropped = find(before, /\bdrop\s*\(/, positions.d3d);
  let isolated = false;
  for (let open = body.indexOf("{"); open >= 0 && open < positions.runtime; open = body.indexOf("{", open + 1)) {
    const block = blockAt(body, open);
    if (block && block.end > positions.d3d && block.end < create) isolated = true;
  }
  assert.ok(
    dropped > positions.d3d || isolated,
    "expected D3D probe handles to be dropped inside the preflight before creating fixture windows",
  );

  const d3dPanics = literalPanics(fixture, [
    "D3D_RUNTIME_FAILED",
    "D3D_SOURCE_FAILED",
    "D3D_DXGI_FAILED",
    "D3D_WINRT_FAILED",
    "D3D_DEVICE_FAILED",
    "D3D_DEVICE_NULL",
    "D3D_CONTEXT_NULL",
    "D3D_VIDEO_UNAVAILABLE",
    "D3D_MULTITHREAD_FAILED",
    "D3D_ADAPTER_DESC_FAILED",
  ]);
  for (const panic of d3dPanics) {
    assert.ok(
      panic.index >= start && panic.index < start + create,
      `expected ${panic.label} to be raised during the preflight before fixture windows`,
    );
  }
  assert.match(
    fixture,
    /\.\s*chain\s*\(\s*\)/,
    "expected WindowSource::open(None) failures to classify through error.chain()",
  );
});

test("owned WGC lifecycle freezes the retired slot after destruction and awaits shutdown", () => {
  const fixture = source(fixturePath).replace(/\s+/g, "");
  function ordered(...steps: string[]) {
    let offset = 0;
    for (const step of steps) {
      const index = fixture.indexOf(step, offset);
      assert.ok(index >= 0, `missing or out of order: ${step}`);
      offset = index + step.length;
    }
  }
  ordered(
    "fnassert_color(", "assert_eq!((frame.width,frame.height),(320,240))",
    "pixels.chunks_exact(4).all(", "ifwhite{value>230}else{value<25}",
    "fnretired_baseline(", "slot.try_newer(0,false)", "assert_color(&frame,true)",
    "whileInstant::now()<deadline", "slot.try_newer(seq,false)",
    "assert_eq!(next,initial+1,", "assert_color(&frame,true)", "seq=next;",
    "!target.frames.retired()", "stable_since.elapsed()", "target.state()", "returnseq;",
    "drop(white);", "letclosed_seq=retired_baseline(&target,old.slot(),&black);",
    "expect_quiet(old.slot(),closed_seq,&[&black]);", "letreplacement=TestWindow::new(6);",
    "expect_quiet(old.slot(),closed_seq,&[&black,&replacement]);",
    "letfresh=Target::new(black_window,2);", "expect_color(&fresh,new.slot(),&[&black,&replacement],false);",
    "old.slot().try_newer(closed_seq,false).is_none()", "drop(old);", "drop(new);",
    "whileInstant::now()<deadline", "old_worker.strong_count()==0&&new_worker.strong_count()==0",
  );
});

test("window capture subscribes to closure before slow setup and rechecks availability", () => {
  const parent = source("window.rs");
  const start = parent.indexOf("fn open(target: Arc<Target>, luid: Option<u64>) -> Result<Self>");
  const end = parent.indexOf("\n    }", start);
  assert.ok(start >= 0 && end > start, "expected WindowCapture::open");
  const open = parent.slice(start, end);
  assert.match(open, /let available =\s*\|\|\s*!target\.frames\.retired\(\)\s*&&\s*desktop::user_desktop\(\)\s*&&\s*target\.window\.visible\(\);/);
  const create = open.indexOf("CreateForWindow");
  const attach = open.indexOf("ClosedSubscription::attach(");
  const sourceLine = open.indexOf("WindowSource::open(luid)");
  const device = open.indexOf("CreateDirect3D11DeviceFromDXGIDevice");
  const startStream = open.indexOf("CaptureStream::start");
  const first = open.indexOf("ensure!(");
  const afterAttach = open.indexOf("ensure!(", attach);
  const afterDevice = open.indexOf("ensure!(", device);
  const afterStart = open.indexOf("ensure!(", startStream);
  for (const [name, index] of Object.entries({
    create, attach, sourceLine, device, startStream, first, afterAttach, afterDevice, afterStart,
  })) {
    assert.ok(index >= 0, name);
  }
  assert.ok(first < create);
  assert.ok(create < attach && attach < afterAttach);
  assert.ok(afterAttach < sourceLine && attach < device);
  assert.ok(device < afterDevice && afterDevice < startStream);
  assert.ok(startStream < afterStart && afterStart < open.length);

  const helperStart = parent.indexOf("struct ClosedSubscription");
  const helperEnd = parent.indexOf("struct WindowCapture", helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart, "expected ClosedSubscription helper");
  const helper = parent.slice(helperStart, helperEnd);
  const subscribe = helper.indexOf("item.Closed(");
  const retire = helper.indexOf(".retire()");
  const remove = helper.indexOf("RemoveClosed(");
  assert.ok(subscribe >= 0 && subscribe < retire, "expected closure subscription to retire the target");
  assert.ok(retire < remove, "expected drop cleanup to remove the closure subscription");
});

test("window capture helper path keeps its parent and child video-only", () => {
  const parent = source("window.rs");
  const sourceFn = functionBody(parent, "source");
  assert.match(sourceFn.signature, /\bfn\s+source\s*\(\s*luid\s*:\s*Option<u64>\s*\)/, "expected the existing video-only source(luid) constructor");
  assert.doesNotMatch(sourceFn.body, /\bWindowSource\s*::\s*open\b|\bCpu\b|\bBgraReadback\b/, "expected source(luid) to remain video-only");
  const helper = source("window/helper.rs");
  assert.match(helper, /\bsource\s*\(\s*None\s*\)/, "expected the helper parent to keep source(None)");
  const child = /\bWindowCapture\s*::\s*open\s*\(\s*target\.clone\(\)\s*,\s*Some\s*\(\s*luid\s*\)\s*\)/.exec(helper);
  assert.ok(child, "expected the helper child to open capture with Some(luid)");
  assert.match(helper.slice(child.index), /\bsrc\s*\.\s*video\s*\(\s*\)\s*\?/, "expected the helper child to require src.video()? inside copy");
});

test("owned WGC lifecycle compares the real frame storage with the chosen GPU mode", () => {
  const fixture = source(fixturePath);
  const color = functionBody(fixture, "assert_color");
  const chosen = /\bframe\.gpu\.is_some\(\)\s*==\s*(?!true\b|false\b|frame\b)[A-Za-z_]\w*|\bassert_eq!\s*\(\s*frame\.gpu\.is_some\(\)\s*,\s*(?!true\b|false\b|frame\b)[A-Za-z_]\w*/;
  assert.match(color.body, chosen, "expected assert_color to compare actual frame.gpu.is_some() == the chosen expected GPU mode");
  assert.doesNotMatch(color.body, /\bassert!\s*\(\s*frame\.gpu\.is_some\(\)\s*,/, "expected the hardcoded GPU-only frame assertion to be replaced");
  assert.doesNotMatch(fixture.replace(/\s+/g, ""), /\bframe\.gpu\.is_some\(\)&&/, "expected previous_color to compare storage instead of silently skipping CPU frames");
});

test("owned WGC lifecycle verifies the white center hit before the second black occluder exists", () => {
  const fixture = source(fixturePath).replace(/\s+/g, "");
  const white = fixture.indexOf("letwhite=TestWindow::new(6);");
  const whiteWindow = fixture.indexOf("letwhite_window=Window::identify(white.0);", white);
  const target = fixture.indexOf("lettarget=Target::new(white_window,1);", whiteWindow);
  const black = fixture.indexOf("letblack=TestWindow::new(4);", target);
  assert.ok(white >= 0, "expected the first owned white fixture window");
  assert.ok(whiteWindow > white && target > whiteWindow, "expected the owned white target before any black window");
  assert.ok(black > target, "the second black window must be created only after the initial center hit");
  assert.equal(
    fixture.indexOf("letblack=TestWindow::new(4);"),
    black,
    "expected exactly one black fixture window, created after the white center hit",
  );
  const beforeBlack = fixture.slice(target, black);
  const hit =
    /assert_eq!\(target\.point\(0\.5,0\.5\),Some\(POINT\{x:210,y:170\}\)\);/.test(beforeBlack) ||
    /letcenter=target\.point\(0\.5,0\.5\)\.expect\("[^"]+"\);assert_eq!\((?:center,POINT\{x:210,y:170\}|\(center\.x,center\.y\),\(210,170\))\);/.test(beforeBlack);
  assert.ok(hit, "expected a successful bounded center hit on the owned white target before black is created");
  const overlap = fixture.indexOf("assert!(target.point(0.5,0.5).is_none(),", black);
  assert.ok(overlap > black, "expected the current overlap to refuse the same center hit");
  assert.match(
    fixture.slice(overlap),
    /^assert!\(target\.point\(0\.5,0\.5\)\.is_none\(\),"[^"]*"\);/,
    "expected the occluded center hit refusal after black exists",
  );
  assert.ok(
    fixture.indexOf("letold=Source::Window(target.clone()).subscribe(30,0,false);", overlap) > overlap,
    "expected the initial subscription after the overlap check",
  );
});

test("owned WGC lifecycle rejects transparent zero pixels via opacity", () => {
  const fixture = source(fixturePath).replace(/\s+/g, "");
  const start = fixture.indexOf("fnassert_color(");
  const next = fixture.indexOf("fnexpect_color(", start);
  assert.ok(start >= 0 && next > start, "expected the assert_color helper");
  const color = fixture.slice(start, next);
  const all = color.indexOf("pixels.chunks_exact(4).all(");
  assert.ok(all >= 0, "expected every captured pixel to be checked");
  const checked = color.slice(all);
  assert.match(
    checked,
    /pixel\[3\]\s*==\s*(?:255(?!\d)|0xff(?![0-9a-f]))/i,
    "expected assert_color's all-pixels predicate to require exact pixel[3] == 255 (or 0xff)",
  );
  assert.doesNotMatch(
    checked,
    /pixel\[3\]\s*(?:!=|>=|<=|>|<)|(?:!=|>=|<=|>|<)\s*pixel\[3\]/,
    "expected assert_color's all-pixels predicate to use exact equality, not an inequality",
  );
  assert.match(checked, /ifwhite\{value>230\}else\{value<25\}/, "expected RGB color checks to remain");
});

test("owned WGC lifecycle expect_color observes target frames on every wait tick before accepting a frame", () => {
  const fixture = source(fixturePath);
  const expectColor = functionBody(fixture, "expect_color");
  assert.match(
    expectColor.signature,
    /\bfn\s+expect_color\s*\(\s*target\s*:\s*&\s*Target\s*,/,
    "expected expect_color's first parameter to be target: &Target",
  );
  assert.doesNotMatch(expectColor.body, /\.state\s*\(\s*\)/, "expect_color must not call state(), which retires the target");

  const wait = /\b(?:while|loop)\b/.exec(expectColor.body);
  assert.ok(wait, "expected a bounded wait loop in expect_color");
  const loopBlock = blockAt(expectColor.body, wait.index + wait[0].length);
  assert.ok(loopBlock, "expected a wait loop body in expect_color");
  const loop = expectColor.body.slice(loopBlock.start + 1, loopBlock.end);

  const failed = loop.search(/target\s*\.\s*frames\s*\.\s*failed\s*\(\s*\)/);
  const retired = loop.search(/target\s*\.\s*frames\s*\.\s*retired\s*\(\s*\)/);
  assert.ok(failed >= 0, "expected target.frames.failed() inside expect_color's wait loop");
  assert.ok(retired >= 0, "expected target.frames.retired() inside expect_color's wait loop");
  assert.equal(depthAt(loop, failed), 0, "expected target.frames.failed() directly on every wait tick");
  assert.equal(depthAt(loop, retired), 0, "expected target.frames.retired() directly on every wait tick");

  const acceptance = [
    /if\s*let\s+Some\b/,
    /\blet\s+Some\b/,
    /\btry_newer\s*\(/,
    /\bnewest\s*\(/,
    /\blatest\s*\(/,
    /\btry_frame\s*\(/,
    /\bassert_color\s*\(/,
    /\breturn\b/,
  ]
    .map((pattern) => loop.search(pattern))
    .filter((index) => index >= 0);
  assert.ok(acceptance.length > 0, "expected expect_color to accept and verify a frame");
  for (const at of acceptance) {
    assert.ok(
      failed < at && retired < at,
      "expected target.frames.failed() and target.frames.retired() to be checked before accepting a frame",
    );
  }
  assert.match(loop, /assert_color\s*\(/, "expected accepted frames to be checked with assert_color");
});

test("owned WGC lifecycle expect_color checks both targets with exact calls and fixed panic labels", () => {
  const fixture = source(fixturePath);
  const lifecycle = functionBody(fixture, "window_capture_owned_same_title_lifecycle").body.replace(/\s+/g, "");
  const firstCall = "expect_color(&target,old.slot(),&[&white,&black],true);";
  const secondCall = "expect_color(&fresh,new.slot(),&[&black,&replacement],false);";
  const firstAt = lifecycle.indexOf(firstCall);
  const secondAt = lifecycle.indexOf(secondCall);
  assert.ok(firstAt >= 0, "expected expect_color(&target, old.slot(), &[&white, &black], true)");
  assert.ok(secondAt > firstAt, "expected expect_color(&fresh, new.slot(), &[&black, &replacement], false) after the white check");
  const subscribed = lifecycle.indexOf("letold=Source::Window(target.clone()).subscribe(30,0,false);");
  const whiteDropped = lifecycle.indexOf("drop(white);");
  assert.ok(
    subscribed >= 0 && subscribed < firstAt && firstAt < whiteDropped,
    "expected the first white check after subscribing the old slot and before dropping the white window",
  );

  literalPanics(fixture, [
    "FIRST_WHITE_FAILED",
    "FIRST_WHITE_RETIRED",
    "FIRST_WHITE_NO_FRAME",
    "SECOND_BLACK_FAILED",
    "SECOND_BLACK_RETIRED",
    "SECOND_BLACK_NO_FRAME",
  ]);
  assert.doesNotMatch(
    fixture,
    /\b(?:dbg|println|eprintln|print|eprint)!\s*\(|\blog\s*::/,
    "expected fixed literal diagnostics with no raw logs or runtime interpolation",
  );
});

test("owned WGC lifecycle requires fresh bounded repaint transitions from the new black window", () => {
  const fixture = source(fixturePath).replace(/\s+/g, "");
  const helper = /fnexpect_newer\(slot:&FrameSlot,(?:mut)?seq:u64,windows:&\[&TestWindow\],white:bool\)->u64\{/.exec(fixture);
  assert.ok(helper, "expected expect_newer(slot: &FrameSlot, mut seq: u64, windows: &[&TestWindow], white: bool) -> u64");
  const helperEnd = fixture.indexOf("fn", helper.index + 3);
  assert.ok(helperEnd > helper.index, "expected the helper to end before the next function");
  const helperBody = fixture.slice(helper.index, helperEnd);
  assert.match(helperBody, /letdeadline=Instant::now\(\)\+FRAME_LIMIT;/, "expected a bounded wait");
  assert.match(helperBody, /whileInstant::now\(\)<deadline\{/, "expected the wait to be bounded by the deadline");
  assert.match(helperBody, /pump_owned\(windows\);/, "expected message pumping while waiting");
  assert.match(helperBody, /slot\.wait_change\(seq,0,TICK,false\);/, "expected a change wait based at seq");
  assert.match(helperBody, /ifletSome\(\(next,frame\)\)=slot\.try_newer\(seq,false\)\{/, "expected only frames strictly newer than seq");
  assert.match(helperBody, /assert!\(next>seq,/, "expected the helper to reject non-advancing frames");
  assert.match(helperBody, /assert_color\(&frame,white\);/, "expected the observed color to be asserted");
  assert.match(helperBody, /returnnext;/, "expected the observed sequence to be returned");
  assert.match(helperBody, /panic!\("[^"]+"\);/, "expected timeout failure instead of success");

  const freshNew = fixture.indexOf("letfresh=Target::new(black_window,2);");
  const ready = fixture.indexOf("assert!(fresh.ready());", freshNew);
  const workers = fixture.indexOf("letold_worker=Arc::downgrade(&old.shared);", ready);
  assert.ok(freshNew >= 0 && ready > freshNew && workers > ready, "expected the new black target to settle before teardown");
  const transition = fixture.slice(ready, workers);
  const baseline = /let\((\w+),(\w+)\)=new\.slot\(\)\.try_newer\(0,false\)\.expect\("[^"]+"\);assert_color\(&\2,false\);black\.repaint\(true\);/.exec(transition);
  assert.ok(baseline, "expected a captured black baseline before repainting the new window white");
  const baselineSeq = baseline[1];
  const afterBaseline = transition.slice(baseline.index + baseline[0].length);
  const lit = new RegExp(
    `(?:^|;)let(\\w+)=expect_newer\\(new\\.slot\\(\\),${baselineSeq},&\\[&black,&replacement\\],true\\);(?:assert!\\(\\1>${baselineSeq}(?:,"[^"]*")?\\);)?black\\.repaint\\(false\\);`,
  ).exec(afterBaseline);
  assert.ok(lit, "expected a strictly newer white frame from expect_newer before repainting black");
  const litSeq = lit[1];
  const afterLit = afterBaseline.slice(lit.index + lit[0].length);
  const back = new RegExp(
    `(?:^|;)let(\\w+)=expect_newer\\(new\\.slot\\(\\),${litSeq},&\\[&black,&replacement\\],false\\);(?:assert!\\(\\1>${litSeq}(?:,"[^"]*")?\\);)?`,
  ).exec(afterLit);
  assert.ok(back, "expected a strictly newer black frame from expect_newer after the white transition");
});

test("owned WGC lifecycle expect_newer repaints each tick and only skips a solid opaque previous color", () => {
  const fixture = source(fixturePath).replace(/\/\/[^\n]*/g, "").replace(/\s+/g, "");
  const helper = /fnexpect_newer\(slot:&FrameSlot,mutseq:u64,windows:&\[&TestWindow\],white:bool\)->u64\{/.exec(fixture);
  assert.ok(helper, "expected expect_newer to take mut seq so a previous-color frame can advance it");
  const helperEnd = fixture.indexOf("}fn", helper.index + 3);
  const body = fixture.slice(helper.index, helperEnd >= 0 ? helperEnd + 1 : fixture.length);

  const loopStart = body.indexOf("whileInstant::now()<deadline{");
  assert.ok(loopStart >= 0, "expected a deadline-bounded wait loop");
  const panicAt = body.indexOf("panic!(", loopStart);
  assert.ok(panicAt > loopStart, "expected timeout failure after the bounded loop");

  const pump = body.indexOf("pump_owned(windows);windows[0].repaint(white);", loopStart);
  assert.ok(
    pump > loopStart && pump < panicAt,
    "expected owned message pumping followed by the expected-color repaint via windows[0] every tick",
  );
  const wait = body.indexOf("slot.wait_change(seq,0,TICK,false);", pump);
  assert.ok(wait > pump && wait < panicAt, "expected the repaint every tick to precede the change wait");

  const tryNewer = body.indexOf("ifletSome((next,frame))=slot.try_newer(seq,false){", wait);
  assert.ok(tryNewer > wait && tryNewer < panicAt, "expected only frames strictly newer than seq");
  const advance = body.indexOf("assert!(next>seq,", tryNewer);
  assert.ok(advance > tryNewer && advance < panicAt, "expected the helper to reject non-advancing frames");

  const skipBranch = "ifprevious_color(&frame,!white){seq=next;continue;}";
  const skip = body.indexOf(skipBranch, advance);
  assert.ok(
    skip > advance && skip < panicAt,
    "expected the first queued older frame to be skipped only through previous_color inside the deadline",
  );
  const skipped = skip + skipBranch.length;
  const assertAt = body.indexOf("assert_color(&frame,white);", skipped);
  assert.ok(assertAt === skipped, "expected non-skipped frames to be asserted as the expected color only after the skip branch");
  const returnAt = body.indexOf("returnnext;", assertAt);
  assert.ok(returnAt === assertAt + "assert_color(&frame,white);".length, "expected the expected-color frame to be returned after assertion");
  assert.ok(returnAt < panicAt, "expected the skip branch and return to stay inside the bounded loop");

  const previousStart = fixture.indexOf("fnprevious_color(");
  assert.ok(previousStart >= 0, "expected a previous_color predicate for the opposite solid color");
  const previousEnd = fixture.indexOf("}fn", previousStart + 3);
  const previous = fixture.slice(previousStart, previousEnd >= 0 ? previousEnd + 1 : fixture.length);
  assert.match(previous, /^fnprevious_color\([^,()]+:&Frame,[^:()]+:bool\)->bool\{/, "expected previous_color(frame: &Frame, white: bool) -> bool");
  assert.match(previous, /frame\.pixels\(\)/, "expected previous_color to inspect captured pixels");
  assert.match(previous, /chunks_exact\(4\)\.all\(/, "expected previous_color to require every pixel to match");
  const all = previous.indexOf("chunks_exact(4).all(");
  assert.ok(all >= 0, "expected previous_color's all-pixels predicate");
  const checked = previous.slice(all);
  assert.match(
    checked,
    /pixel\[3\]\s*==\s*(?:255(?!\d)|0xff(?![0-9a-f]))/i,
    "expected previous_color's all-pixels predicate to require exact pixel[3] == 255 (or 0xff)",
  );
  assert.doesNotMatch(
    checked,
    /pixel\[3\]\s*(?:!=|>=|<=|>|<)|(?:!=|>=|<=|>|<)\s*pixel\[3\]/,
    "expected previous_color's all-pixels predicate to use exact equality, not an inequality",
  );
  assert.match(previous, /value>230/, "expected previous_color to check the white opposite color");
  assert.match(previous, /value<25/, "expected previous_color to check the black opposite color");
});

test("owned WGC fixture source has no direct external actuation or fallback paths", () => {
  const fixture = source(fixturePath);
  for (const [scope, pattern] of [
    ["window discovery", /\b(?:Enum(?:Windows|DesktopWindows|ThreadWindows|ChildWindows)|FindWindow(?:Ex)?[AW]?)\b|\b(?:window|super)\s*::\s*list\s*\(/],
    ["window activation", /\b(?:SetForegroundWindow|SetActiveWindow|SetFocus|BringWindowToTop|SwitchToThisWindow)\b|\.\s*activate\s*\(/],
    ["pointer or input", /\b(?:SetCursorPos|SetPhysicalCursorPos|SendInput|InjectTouchInput|mouse_event|keybd_event)\b/],
    ["desktop lock or switch", /\b(?:LockWorkStation|SwitchDesktop|SetThreadDesktop)\b/],
    ["display capture", /\b(?:CreateForMonitor|DuplicateOutput\w*|BitBlt|StretchBlt|PrintWindow|GetDesktopWindow)\b|\bSource\s*::\s*Display\b|\bGet(?:Window)?DC\s*\(\s*None\s*\)/],
    ["helper process or pixel persistence", /\b(?:test_child|helper_main|Command)\b|\bfs\s*::\s*write\b|\bFile\s*::\s*create\b/],
  ] as const) {
    assert.doesNotMatch(fixture, pattern, scope);
  }
});

test("owned WGC fixture independently probes D3D11 video storage in a test-only helper", () => {
  const parent = source("window.rs");
  const module = /#\[\s*cfg\s*\(\s*test\s*\)\s*\]\s*mod\s+tests\s*\{(?<body>[\s\S]*)\n\}\s*$/.exec(parent);
  assert.ok(module?.groups, "expected the existing cfg(test) module");
  const tests = module.groups.body;
  assert.doesNotMatch(
    parent.slice(0, module.index),
    /\bexpected_video_storage\b/,
    "expected expected_video_storage() to exist only inside the window.rs test module",
  );
  const helper = functionBody(tests, "expected_video_storage");
  assert.match(
    helper.signature,
    /\bfn\s+expected_video_storage\s*\(\s*\)\s*->\s*bool\b/,
    "expected fn expected_video_storage() -> bool",
  );
  const body = helper.body;
  const flat = body.replace(/\s+/g, " ").trim();
  assert.doesNotMatch(
    body,
    /\bWindowSource\b|\bEXPECTED_GPU\b|\bis_gpu\s*\(|\bsource\s*\(/,
    "expected the helper to create its own D3D11 device instead of reusing WindowSource or probe GPU state",
  );
  assert.match(
    flat,
    /\bD3D11CreateDevice\s*\(\s*None\s*,/,
    "expected the helper to create a local default-adapter D3D11 device",
  );
  assert.match(
    flat,
    /\bcast\s*::\s*<[^>]*\bID3D11VideoDevice\s*>\s*\(\s*\)/,
    "expected the helper to actually query ID3D11VideoDevice on the local device",
  );
  assert.match(flat, /\bE_NOINTERFACE\b/, "expected the helper to name E_NOINTERFACE explicitly");
  assert.match(flat, /\bDXGI_ERROR_UNSUPPORTED\b/, "expected the helper to name DXGI_ERROR_UNSUPPORTED explicitly");
  assert.match(flat, /\btrue\b/, "expected a video-device-supported GPU branch");
  assert.doesNotMatch(
    flat,
    /\bErr\s*\([^)]*\)\s*=>\s*\{?\s*(?:return\s+)?false\b|\b(?:unwrap_or|map_or)\s*\(\s*false\b/,
    "expected errors other than E_NOINTERFACE/DXGI_ERROR_UNSUPPORTED not to fall back to CPU storage",
  );
  for (const code of ["E_NOINTERFACE", "DXGI_ERROR_UNSUPPORTED"] as const) {
    const direct = new RegExp(
      `(?:\\bif\\b[^;{}]*?\\b${code}\\b[^;{}]*?(?:=>|\\{)[^;{}]*?\\bfalse\\b` +
        `|\\bmatches!\\s*\\([^;{}]*?\\b${code}\\b[^;{}]*?(?:=>|\\{)[^;{}]*?\\bfalse\\b)`,
    ).test(flat);
    let viaPredicate = false;
    if (!direct) {
      for (const match of body.matchAll(/\bfn\s+([A-Za-z_]\w*)\s*\([^)]*\)\s*->\s*bool\b/g)) {
        const name = match[1] ?? "";
        const nested = functionBody(body, name);
        const guard = new RegExp(`\\bif\\b[^;{}]*?\\b${name}\\b[^;{}]*?(?:=>|\\{)[^;{}]*?\\bfalse\\b`);
        if (new RegExp(`\\b${code}\\b`).test(nested.body) && guard.test(flat)) {
          viaPredicate = true;
          break;
        }
      }
    }
    if (!direct && !viaPredicate) {
      for (const match of body.matchAll(/\blet\s+([A-Za-z_]\w*)(?:\s*:\s*bool)?\s*=\s*([^;]*);/g)) {
        const name = match[1] ?? "";
        const expression = match[2] ?? "";
        const guard = new RegExp(`\\bif\\b[^;{}]*?\\b${name}\\b[^;{}]*?(?:=>|\\{)[^;{}]*?\\bfalse\\b`);
        if (new RegExp(`\\b${code}\\b`).test(expression) && guard.test(flat)) {
          viaPredicate = true;
          break;
        }
      }
    }
    assert.ok(
      direct || viaPredicate,
      `expected ${code} only to select CPU storage through an explicit guarded branch`,
    );
  }
});

test("owned WGC lifecycle checks the probe GPU mode against independent expected video storage", () => {
  const fixture = source(fixturePath);
  const start = fixture.search(/\bfn\s+window_capture_owned_same_title_lifecycle\b/);
  assert.ok(start >= 0, "expected the lifecycle test");
  const body = fixture.slice(start);
  const create = body.search(/\bTestWindow\s*::\s*new\s*\(/);
  assert.ok(create >= 0, "expected same-process TestWindow creation");
  const preflight = body.slice(0, create);
  assert.match(
    preflight,
    /\bWindowSource\s*::\s*open\s*\(\s*None\s*\)/,
    "expected the lifecycle preflight to keep probing WindowSource::open(None)",
  );
  const expectedCall = String.raw`(?:[A-Za-z_]\w*\s*::\s*)*\bexpected_video_storage\s*\(\s*\)`;
  assert.match(
    preflight,
    new RegExp(expectedCall),
    "expected the lifecycle preflight to use the independent expected_video_storage() capability",
  );

  const probeBindings = new Set<string>();
  const expectedBindings = new Set<string>();
  for (const match of preflight.matchAll(
    /\blet\s+(?:mut\s+)?([A-Za-z_]\w*)(?:\s*:\s*bool)?\s*=\s*probe\s*\.\s*is_gpu\s*\(\s*\)\s*;/g,
  )) {
    probeBindings.add(match[1] ?? "");
  }
  for (const match of preflight.matchAll(
    new RegExp(
      `\\blet\\s+(?:mut\\s+)?([A-Za-z_]\\w*)(?:\\s*:\\s*bool)?\\s*=\\s*${expectedCall}\\s*;`,
      "g",
    ),
  )) {
    expectedBindings.add(match[1] ?? "");
  }
  const probes = [
    String.raw`probe\s*\.\s*is_gpu\s*\(\s*\)`,
    ...[...probeBindings].filter(Boolean).map((name) => `\\b${name}\\b`),
  ];
  const expecteds = [
    expectedCall,
    ...[...expectedBindings].filter(Boolean).map((name) => `\\b${name}\\b`),
  ];
  const probe = `(?:${probes.join("|")})`;
  const expected = `(?:${expecteds.join("|")})`;
  const compared = new RegExp(
    `(?:\\bassert_eq!\\s*\\(\\s*(?:${probe})\\s*,\\s*(?:${expected})` +
      `|\\bassert_eq!\\s*\\(\\s*(?:${expected})\\s*,\\s*(?:${probe})` +
      `|(?:${probe})\\s*==\\s*(?:${expected})` +
      `|(?:${expected})\\s*==\\s*(?:${probe})` +
      `|(?:${probe})\\s*!=\\s*(?:${expected})` +
      `|(?:${expected})\\s*!=\\s*(?:${probe}))`,
  );
  assert.match(
    preflight,
    compared,
    "expected the lifecycle preflight to test probe.is_gpu() against expected_video_storage()",
  );

  const setArgs: string[] = [];
  for (const match of preflight.matchAll(/\bEXPECTED_GPU\s*\.\s*set\s*\(/g)) {
    const open = (match.index ?? 0) + match[0].length - 1;
    let depth = 0;
    let end = -1;
    for (let i = open; i < preflight.length; i++) {
      if (preflight[i] === "(") depth++;
      else if (preflight[i] === ")") {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    assert.ok(end > open, "expected EXPECTED_GPU.set(...) to be closed");
    setArgs.push(preflight.slice(open + 1, end));
  }
  assert.ok(setArgs.length > 0, "expected the preflight to initialize EXPECTED_GPU");
  for (const arg of setArgs) {
    const value = arg.replace(/\s+/g, " ").trim();
    assert.doesNotMatch(
      value,
      /\bprobe\b/,
      "expected EXPECTED_GPU not to be derived from probe.is_gpu()",
    );
    assert.ok(
      expectedBindings.has(value) || new RegExp(`^${expectedCall}$`).test(value),
      `expected EXPECTED_GPU to be initialized from expected_video_storage(), got: ${value}`,
    );
  }
  assert.doesNotMatch(
    fixture,
    /\bEXPECTED_GPU\s*\.\s*set\s*\(\s*probe\s*\.\s*is_gpu\s*\(\s*\)\s*\)/,
    "expected EXPECTED_GPU not to be set directly from probe.is_gpu()",
  );
});

test("window capture tests compare frame GPU storage against an explicit expected mode", () => {
  const parent = source("window.rs");
  const check = functionBody(parent, "check_capture");
  const signature = check.signature.replace(/\s+/g, " ");
  assert.match(
    signature,
    /\bfn\s+check_capture\b(?:\s*<[^{;]*>)?\s*\(\s*expected_gpu\s*:\s*bool\s*,\s*start\s*:/,
    "expected check_capture(expected_gpu: bool, start: ...)",
  );
  const body = check.body.replace(/\s+/g, " ").trim();
  const gpuBindings = new Set<string>();
  for (const match of check.body.matchAll(
    /\blet\s+(?:mut\s+)?([A-Za-z_]\w*)(?:\s*:\s*bool)?\s*=\s*f\s*\.\s*gpu\s*\.\s*is_some\s*\(\s*\)\s*;/g,
  )) {
    gpuBindings.add(match[1] ?? "");
  }
  const gpuTerms = [
    String.raw`f\s*\.\s*gpu\s*\.\s*is_some\s*\(\s*\)`,
    ...[...gpuBindings].filter(Boolean).map((name) => `\\b${name}\\b`),
  ];
  const gpu = `(?:${gpuTerms.join("|")})`;
  const compares = new RegExp(
    `(?:\\bassert_eq!\\s*\\(\\s*(?:${gpu})\\s*,\\s*expected_gpu\\b` +
      `|\\bassert_eq!\\s*\\(\\s*expected_gpu\\s*,\\s*(?:${gpu})` +
      `|(?:${gpu})\\s*==\\s*expected_gpu\\b` +
      `|expected_gpu\\s*==\\s*(?:${gpu}))`,
  ).test(body);
  assert.ok(
    compares,
    "expected check_capture to compare f.gpu.is_some() with expected_gpu",
  );
  assert.doesNotMatch(
    body,
    /\bf\s*\.\s*gpu\s*\.\s*is_some\s*\(\s*\)\s*\)|\bassert!\s*\(\s*target\s*\.\s*ready\s*\(\s*\)\s*&&\s*f\s*\.\s*gpu\s*\.\s*is_some\s*\(\s*\)\s*[,)]/,
    "expected check_capture to drop the fixed GPU-only frame assertion",
  );

  const local = functionBody(parent, "window_capture_survives_occlusion_and_resize");
  assert.match(
    local.body,
    /\bcheck_capture\s*\(\s*expected_video_storage\s*\(\s*\)\s*,/,
    "expected window_capture_survives_occlusion_and_resize to call check_capture(expected_video_storage(), ...)",
  );
  const helper = functionBody(parent, "window_capture_helper_survives_occlusion_and_resize");
  assert.match(
    helper.body,
    /\bcheck_capture\s*\(\s*true\s*,/,
    "expected window_capture_helper_survives_occlusion_and_resize to call check_capture(true, ...)",
  );
});
