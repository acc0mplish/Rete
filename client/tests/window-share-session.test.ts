import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// The Windows host is excluded from portable builds. Check its dispatch wiring
// alongside the portable Rust lifecycle tests.
const host = readFileSync(new URL("../src-tauri/src/host/application.rs", import.meta.url), "utf8");
function method(name: string) {
  const start = host.indexOf("async fn " + name + "(");
  const end = host.indexOf("\n    }", start);
  assert.ok(start >= 0 && end > start, name);
  return host.slice(start, end);
}

function syncMethod(name: string) {
  const start = host.indexOf("fn " + name + "(");
  const end = host.indexOf("\n    }", start);
  assert.ok(start >= 0 && end > start, name);
  return host.slice(start, end);
}

test("window loss retires input before dispatching pause and clipboard requests", () => {
  assert.match(method("clear"), /retire\(self\.selection\.invalidate\(\)[\s\S]*target\.retire\(\);[\s\S]*input\.cancel\(\);[\s\S]*Pipeline::suspend[\s\S]*\)\.await/);
  assert.match(method("list"), /\{\s*self\.clear\(\)\.await;/);
  const request = method("request").replace(/\/\/[^\n]*/g, "");
  assert.match(request, /RequestOwner::new\(self\.identity\.is_none\(\), self\.selection\.owner\(\)\)[\s\S]*s\.target\.state\(\)[^{]*\{\s*self\.list\(state\)\.await\?;[\s\S]*let current = self\.selection\.owner\(\);\s*let owns = owner\.owns\(current\);\s*match req/);
  assert.match(request, /Request::Application\(id\) if owner\.can_choose\(current\)/);
  for (const branch of ["ResizeApplication { id, size }", "Input(events)", "View(streams)", "Keyframe(req)"]) {
    assert.ok(request.includes(`Request::${branch} if owns`), branch);
  }
  assert.match(request, /Request::Settings\(settings\) => \{\s*self\.settings = settings;\s*self\.sync_video\(\)\.await;/);
  assert.match(request, /Request::ClipboardFiles\(offer\) => offer\.ready\(\)/);
});

test("fresh selection honors session pause before starting another pipeline", () => {
  const select = method("select");
  assert.match(select, /self\.clear\(\)\.await;[\s\S]*self\.selection\.select\([\s\S]*pipeline: None,[\s\S]*first_seq: self\.flows\.get\(0\)\.unwrap\(\)\.next_seq\(\),[\s\S]*self\.report\(\)\?;\s*self\.sync_video\(\)\.await;/);
  assert.doesNotMatch(select, /self\.settings\s*=|Pipeline::start/);
  assert.match(method("sync_video"), /match video_action\(settings\.video_paused, s\.pipeline\.is_some\(\)\)[\s\S]*VideoAction::Suspend => Pipeline::suspend[\s\S]*VideoAction::Start => \{[^}]*Pipeline::start/);
});

test("revocation retires the target before pending input or teardown can continue", () => {
  const revoke = syncMethod("revoke_input");
  assert.match(revoke, /selection\.active_mut\(\)[\s\S]*s\.target\.retire\(\);[\s\S]*s\.input\.cancel\(\);/);
  assert.ok(revoke.indexOf("target.retire()") < revoke.indexOf("input.cancel()"));
  assert.match(host, /impl Drop for Application \{\s*fn drop\(&mut self\) \{\s*if let Some\(s\) = self\.selection\.active_mut\(\) \{\s*s\.target\.retire\(\);\s*s\.input\.cancel\(\);\s*\}\s*\}\s*\}/);
});
