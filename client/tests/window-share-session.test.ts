import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// The Windows host is excluded from portable builds. Check its dispatch wiring
// alongside the portable Rust tests for Selection::invalidate and fresh IDs.
const host = readFileSync(new URL("../src-tauri/src/host/application.rs", import.meta.url), "utf8");
function method(name: string) {
  const start = host.indexOf("async fn " + name + "(");
  const end = host.indexOf("\n    }", start);
  assert.ok(start >= 0 && end > start, name);
  return host.slice(start, end);
}

test("window loss retires input before dispatching pause and clipboard requests", () => {
  assert.match(method("clear"), /selection\.invalidate\(\)[\s\S]*target\.retire\(\);[\s\S]*input\.cancel\(\);[\s\S]*Pipeline::suspend/);
  assert.match(method("list"), /\{\s*self\.clear\(\)\.await;/);
  const request = method("request").replace(/\/\/[^\n]*/g, "");
  assert.match(request, /s\.target\.state\(\)[^{]*\{\s*self\.list\(state\)\.await\?;\s*if matches!\(&req, Request::Application\(_\)\) \{\s*return Ok\(\(\)\);\s*\}\s*\}\s*match req/);
  assert.match(request, /Request::Settings\(settings\) => \{\s*self\.settings = settings;\s*self\.sync_video\(\)\.await;/);
  assert.match(request, /Request::ClipboardFiles\(offer\) => offer\.ready\(\)/);
});

test("fresh selection honors session pause before starting another pipeline", () => {
  const select = method("select");
  assert.match(select, /self\.selection\.select\([\s\S]*pipeline: None,[\s\S]*self\.sync_video\(\)\.await;/);
  assert.doesNotMatch(select, /self\.settings\s*=|Pipeline::start/);
  assert.match(method("sync_video"), /let settings = self\.quality\(\);[\s\S]*if settings\.video_paused \{\s*Pipeline::suspend[^}]*\} else if [^}]*\} else \{[^}]*Pipeline::start/);
});
