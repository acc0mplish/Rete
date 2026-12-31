// Offline stand-in for @tauri-apps/api/core used by tailscale-accounts-fixture.js.
// TailscaleAccounts only reaches this module when the user activates an action.
export function invoke(cmd, args) {
  return window.__reteTailscaleInvoke(cmd, args);
}
