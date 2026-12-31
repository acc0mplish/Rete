import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const captureDir = new URL("../src-tauri/src/host/capture/", import.meta.url);
const include = /\binclude!\s*\(\s*"window\/owned_lifecycle\.rs"\s*\)\s*;/;
const fixturePath = "window/owned_lifecycle.rs";

function source(path: string): string {
  return readFileSync(new URL(path, captureDir), "utf8").replace(/^\s*\/\/[^\n]*/gm, "");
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
    "letfresh=Target::new(black_window,2);", "expect_color(new.slot(),&[&black,&replacement],false);",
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
  const sourceLine = open.indexOf("source(luid)");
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
