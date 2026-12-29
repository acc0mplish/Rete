import "../../src/styles.css";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import PeripheralConsent from "../../src/components/PeripheralConsent";
import { PeripheralConsent as ConsentController } from "../../src/lib/peripheral-consent";
import { PeripheralOccupancy } from "../../src/lib/peripheral-occupancy";

const OWNER = "session-a";
const OTHER = "session-b";
const events = [];
let now = 1_000;
let controller;
let lang = "en";
let scenario = "pending";

const container = document.getElementById("root");
container.tabIndex = -1;
const root = createRoot(container);

function device(id, kind = "microphone", driver = "ready", policy = "allow") {
  return { id, kind, synthetic: true, driver, policy };
}

function build() {
  now = 1_000;
  const occupancy = new PeripheralOccupancy(() => now);
  const control = new ConsentController(occupancy);
  switch (scenario) {
    case "empty":
      break;
    case "pending":
      control.register(device("mic-1"));
      break;
    case "approved":
      control.register(device("mic-1"));
      control.approve("mic-1");
      break;
    case "rejected":
      control.register(device("mic-1"));
      control.reject("mic-1");
      break;
    case "revoked":
      control.register(device("mic-1"));
      control.approve("mic-1");
      control.revoke("mic-1");
      break;
    case "driver-missing":
      control.register(device("mic-1", "microphone", "missing"));
      control.approve("mic-1");
      break;
    case "policy-blocked":
      control.register(device("mic-1", "microphone", "ready", "deny"));
      control.approve("mic-1");
      break;
    case "in-use":
      control.register(device("mic-1"));
      control.approve("mic-1");
      control.acquire("mic-1", OTHER);
      break;
    case "held":
      control.register(device("mic-1"));
      control.approve("mic-1");
      control.acquire("mic-1", OWNER);
      break;
    case "all-kinds":
      control.register(device("mic-1"));
      control.register(device("cam-1", "camera"));
      control.register(device("usb-1", "peripheral"));
      break;
    default:
      throw new Error("Unknown synthetic scenario");
  }
  return control;
}

function render() {
  flushSync(() => root.render(createElement("div", { className: "app" },
    createElement("div", { className: "settings" },
      createElement("div", { className: "settings-body" },
        createElement("div", { className: "settings-page" },
          createElement("div", { className: "group" },
            createElement("div", { className: "rows" },
              createElement(PeripheralConsent, {
                lang,
                devices: controller.snapshot(OWNER),
                onApprove(id) {
                  events.push({ action: "approve", id });
                  controller.approve(id);
                  render();
                },
                onReject(id) {
                  events.push({ action: "reject", id });
                  controller.reject(id);
                  render();
                },
                onRevoke(id) {
                  events.push({ action: "revoke", id });
                  controller.revoke(id);
                  render();
                },
                onRelease(id) {
                  const released = controller.release(id, OWNER);
                  events.push({ action: "release", id, released });
                  render();
                },
              })))))))));
}

window.peripheralConsentFixture = {
  prepare(nextLang, nextScenario) {
    events.length = 0;
    lang = nextLang;
    scenario = nextScenario;
    controller = build();
    render();
    container.focus();
    return true;
  },
  events() {
    return events.slice();
  },
  mediaGate(id) {
    const holder = controller.occupancy.holder(id);
    const lease = holder?.ownerId === OWNER
      ? holder
      : { deviceId: id, ownerId: OWNER, token: Symbol(id) };
    const result = controller.gate(lease);
    return result.allowed ? { allowed: true } : result;
  },
};
