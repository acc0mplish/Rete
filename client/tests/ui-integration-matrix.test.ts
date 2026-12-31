import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
const rail = src("components/ProRail.tsx");
const dest = src("components/ProDestination.tsx");
const simple = src("components/SimpleHome.tsx");
const home = src("components/HomeView.tsx");
const manage = src("components/management/ManagementShell.tsx");

function mustRemove(source: string, needle: string) {
  const removed = source.replace(needle, "");
  assert.notEqual(removed, source, `expected to find ${needle}`);
  return removed;
}

test("ProRail exposes exactly the nine sidebar navigation ids", () => {
  const ids = (source: string) => [...source.matchAll(/RailItem id="([^"]+)"/g)].map((m) => m[1]);
  const expected = ["home", "devices", "multiview", "sessions", "terminal", "support", "otp-vault", "history", "modules"];
  assert.deepEqual(ids(rail), expected);
  assert.equal(new Set(ids(rail)).size, 9);
  assert.doesNotMatch(rail, /RailItem id="(?:portal|customer)"/);
  const stripped = mustRemove(rail, 'id="otp-vault"');
  assert.deepEqual(ids(stripped), expected.filter((id) => id !== "otp-vault"));
});

test("ProDestination maps every rail page to its destination", () => {
  const mapping: [RegExp, string][] = [
    [/page === "devices" && <MyDevices/, "devices -> MyDevices"],
    [/\(page === "multiview" \|\| page === "terminal"\)[\s\S]{0,160}terminal=\{page === "terminal"\}/, "multiview/terminal -> SplitWorkspace"],
    [/\(page === "support" \|\| page === "portal" \|\| page === "customer"\)[\s\S]{0,120}<SupportHub page=\{page\}/, "support/portal/customer -> SupportHub"],
    [/page === "modules"[\s\S]{0,200}<ModuleCatalogView/, "modules -> ModuleCatalogView"],
    [/page === "otp-vault"[\s\S]{0,500}OtpPolicyStatus/, "otp-vault -> OtpPolicyStatus"],
    [/page === "history"[\s\S]{0,400}hasHistory \? history/, "history -> history"],
    [/page === "sessions"[\s\S]{0,600}<GroupsDestination/, "sessions -> GroupsDestination"],
  ];
  for (const [pattern, label] of mapping) assert.match(dest, pattern, label);
  const withoutSupportHub = mustRemove(dest, "<SupportHub page={page} lang={lang} onPage={onPage} />");
  assert.doesNotMatch(withoutSupportHub, /SupportHub page=\{page\}/);
});

test("SimpleHome shares the DeviceList and ConnectCard controls with HomeView", () => {
  for (const source of [simple, home]) {
    assert.match(source, /import \{ ConnectCard \} from "\.\/ConnectCard"/);
    assert.match(source, /import \{ DeviceList \} from "\.\/DeviceList"/);
  }
  assert.match(simple, /<DeviceList \/>/);
  assert.match(simple, /<ConnectCard \/>/);
  assert.match(home, /<SimpleHome onSwitchToPro=\{\(\) => chooseUiMode\("pro"\)\} \/>/);
  assert.doesNotMatch(mustRemove(simple, "<ConnectCard />"), /<ConnectCard \/>/);
  assert.doesNotMatch(mustRemove(simple, "<DeviceList />"), /<DeviceList \/>/);
});

test("management shell keeps session/login providers and login wiring", () => {
  assert.match(manage, /const LOGIN = "#\/manage\/login";/);
  assert.match(manage, /<WorkspaceLanguage\.Provider value=\{workspaceAccount \? workspaceLang : null\}>/);
  assert.match(manage, /<EnrollmentIssueSession\.Provider[\s\S]{0,200}<OnboardingQueue/);
  assert.match(manage, /<LoginView state=\{state\} onSignIn=\{onSignIn\} onRetry=\{blocked \? onLogout : refresh\}/);
  assert.match(manage, /error\?\.status === 401 && route !== LOGIN[\s\S]{0,120}go\(LOGIN, true\)/);
  assert.doesNotMatch(mustRemove(manage, "<WorkspaceLanguage.Provider value={workspaceAccount ? workspaceLang : null}>"), /<WorkspaceLanguage\.Provider/);
  assert.doesNotMatch(mustRemove(manage, "<EnrollmentIssueSession.Provider"), /<EnrollmentIssueSession\.Provider/);
  assert.doesNotMatch(mustRemove(manage, "onSignIn={onSignIn} "), /<LoginView state=\{state\} onSignIn=\{onSignIn\}/);
});

test("support portal and customer client entries launch their pages to SupportHub", () => {
  assert.match(home, /data-testid="client-sidebar-support-portal"[\s\S]{0,160}setPage\("portal"\)/);
  assert.match(home, /data-testid="client-sidebar-customer-client"[\s\S]{0,160}setPage\("customer"\)/);
  assert.match(home, /<ProDestination page=\{page\} lang=\{lang\} onHome=\{\(\) => setPage\("home"\)\} onPage=\{setPage\}/);
  assert.match(dest, /\(page === "support" \|\| page === "portal" \|\| page === "customer"\)/);
  assert.doesNotMatch(mustRemove(home, 'setPage("portal")'), /client-sidebar-support-portal[\s\S]{0,160}setPage\("portal"\)/);
  assert.doesNotMatch(mustRemove(home, 'setPage("customer")'), /client-sidebar-customer-client[\s\S]{0,160}setPage\("customer"\)/);
});
