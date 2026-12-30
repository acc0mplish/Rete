import { cancelConnect, closeTab, openManagedTerminal, openTerminal } from "../../src/lib/actions";
import { api } from "../../src/lib/api";
import { store } from "../../src/lib/store";
import { createTerminalLifecycle } from "../../src/lib/terminal-lifecycle";
import { ACTIVE_MODULE_ROUTES, routeControl } from "virtual:rete-module-routes";

const server = "synthetic-relay";
const code = "123456";
const token = "managed-fixture-token";
const binding = { assigneeId: "owner", organizationId: "org", targetId: "target", approvalGeneration: 1 };
const personal = { server, code, name: "Personal", os: "Linux", resume: [7], hostKey: "personal-key",
  quality: null, lastUsed: 1 };
const app = { server };
const personalPairing = "personal-pairing";

function check(value, message) {
  if (!value) throw new Error(message);
}

function deferred() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}

window.runTerminalOpenFixture = async () => {
  const results = [];
  store.configureServers(app);
  let nextSid = 0;
  let saves = 0;
  api.saveDevices = async () => { saves++; };

  for (const scenario of ["missing", "denied", "excluded", "loadFailure", "policyChanged", "login", "target", "owner",
    "expiry", "cancelImport", "cancelConnect", "transport", "offline", "operatorRefusal", "wrongToken", "lateOwner",
    "success", "personal"]) {
    const controller = createTerminalLifecycle(binding);
    const owner = controller.start("fixture-window");
    const imports = deferred();
    const transport = deferred();
    const started = deferred();
    const opened = deferred();
    let activeSid = null;
    let event;
    let login = true;
    let policy = scenario !== "denied";
    let now = 100;
    let connects = 0;
    let opens = 0;
    let loads = 0;
    const disconnects = [];
    const expectedSaves = saves;
    store.setDevices([personal], true);
    store.patchDraft({ code, pairing: personalPairing });
    const previousDevices = store.get().devices;
    const previousRecent = store.get().recent;
    const request = {
      code, server, stillCurrent: () => login,
      assignment: scenario === "missing" ? undefined : {
        controller, window: owner, binding, terminalToken: token, now: () => now,
        current: (scope) => ({ scope, binding, ownerId: binding.assigneeId, expiresAt: 100_000,
          policyAllows: policy, grantAllows: true }),
      },
    };

    routeControl.beforeLoad = async () => {
      loads++;
      await imports.promise;
      if (scenario === "loadFailure") throw new Error("synthetic module failure");
    };
    const route = ACTIVE_MODULE_ROUTES[0];
    if (scenario === "excluded") ACTIVE_MODULE_ROUTES.pop();
    api.connect = async (seenCode, options, view, callback) => {
      connects++;
      check(seenCode === code && options.terminal && view === null, "Incorrect terminal target");
      const isPersonal = scenario === "personal";
      check(options.resume === (isPersonal ? personal.resume : null) &&
        options.hostKey === (isPersonal ? personal.hostKey : null) &&
        options.pairing === (isPersonal ? personalPairing : null), "Incorrect credential isolation");
      event = callback;
      const sid = ++nextSid;
      callback({ type: "terminalAvailable", terminals: [{ number: 1, token }] });
      started.release();
      await transport.promise;
      if (scenario === "offline") throw { kind: "hostOffline" };
      if (scenario !== "transport") activeSid = sid;
      return { sid, resume: [9], hostKey: "fixture-key", hostName: "Fixture", hostOs: "Linux" };
    };
    api.command = async (command) => {
      if (command.cmd === "terminalOpen") {
        check(command.sid === activeSid && command.resume?.token === token, "Fresh or wrong terminal open");
        opens++;
        opened.release(command.term);
      } else if (command.cmd === "disconnect") {
        check(command.sid === activeSid, "Disconnect used stale transport ownership");
        disconnects.push(command.sid);
        activeSid = null;
      } else {
        check(command.cmd === "terminalResize", "Unexpected terminal command");
      }
    };

    const isPersonal = scenario === "personal";
    const pending = isPersonal ? openTerminal(code, { pairing: personalPairing }) : openManagedTerminal(request);
    if (scenario === "policyChanged") policy = false;
    if (scenario === "login") login = false;
    if (scenario === "target") store.configureServers({ server: "changed-relay" });
    if (scenario === "owner") controller.assign("new-owner", 2);
    if (scenario === "expiry") now = 100_000;
    if (scenario === "cancelImport") {
      cancelConnect();
      const successor = createTerminalLifecycle(binding);
      const nextImport = deferred();
      routeControl.beforeLoad = () => nextImport.promise;
      const next = openManagedTerminal({
        ...request, assignment: { ...request.assignment, controller: successor, window: successor.start("successor") },
      });
      imports.release();
      await pending;
      check(store.get().draft.busy && connects === 0, "Stale import superseded its successor");
      cancelConnect();
      nextImport.release();
      check(await next === undefined, "Cancelled successor escaped");
    }
    imports.release();

    const reachesTransport = ["cancelConnect", "transport", "offline", "operatorRefusal", "wrongToken", "lateOwner", "success", "personal"].includes(scenario);
    if (reachesTransport) await started.promise;
    if (scenario === "cancelConnect") cancelConnect();
    if (scenario === "transport") api.transportEpoch++;
    transport.release();

    let term;
    if (["operatorRefusal", "wrongToken", "lateOwner", "success", "personal"].includes(scenario)) {
      term = await opened.promise;
      if (scenario === "lateOwner") controller.assign("new-owner", 2);
      if (scenario === "operatorRefusal") {
        event({ type: "terminalFailed", term, error: "unavailable", detail: null });
      } else event({ type: "terminalOpened", term, token: scenario === "wrongToken" ? "other" : token,
        number: 1, offset: 0, replay: 0, resumed: true });
    }
    const session = await pending;
    check(!store.get().draft.busy, "Terminal action left the draft busy");
    check(loads === (["missing", "denied", "excluded"].includes(scenario) ? 0 : 1), "Module loading guard failed");
    check(connects === Number(reachesTransport), "Unexpected transport start");
    check(opens === Number(term !== undefined), "Unexpected terminal start");
    if (scenario === "success") {
      check(session?.kind === "terminal" && session.termState === "open" && session.resumeToken === null,
        "Managed session did not open through the real entry");
      check(await openManagedTerminal(request) === undefined && connects === 1 && session.termState === "open",
        "Duplicate managed action displaced the live owner");
      session.dispose();
      event({ type: "closed", retry: true, reason: { kind: "serverLost" } });
      session.reconnect();
      check(session.sid === null && session.state === "closed" && connects === 1, "Disposed session revived");
    } else {
      check(session === undefined, "Unverified session escaped the action");
    }
    if (isPersonal) {
      const personalSession = store.get().sessions[0];
      check(personalSession?.termState === "open" && store.get().devices[0].resume?.[0] === 9 && saves === expectedSaves + 1,
        "Personal action did not preserve save behavior");
      closeTab(personalSession.id);
      check(store.get().recent[0]?.code === code, "Personal close did not create recent history");
    } else {
      check(store.get().devices === previousDevices && JSON.stringify(store.get().recent) === JSON.stringify(previousRecent) &&
        store.get().sessions.length === 0 && saves === expectedSaves, "Managed session entered personal history");
      if (scenario !== "target") check(store.get().draft.pairing === personalPairing, "Managed action consumed personal draft pairing");
      if (!["success", "cancelImport", "cancelConnect"].includes(scenario)) {
        check(store.get().draft.error?.kind === "terminalUnavailable", "Missing managed failure state");
      }
    }
    check(activeSid === null && disconnects.length === Number(
      ["cancelConnect", "operatorRefusal", "wrongToken", "lateOwner", "success", "personal"].includes(scenario)), "Connection cleanup failed");
    if (scenario === "target") store.configureServers(app);
    if (scenario === "excluded") ACTIVE_MODULE_ROUTES.push(route);
    results.push(scenario);
  }
  return results;
};
