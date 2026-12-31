import "../../src/styles.css";
import { createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { TailscalePicker } from "../../src/components/TailscalePicker";
import { tailscaleCapabilities } from "../../src/lib/tailscale-platform";

const pending = [];
const calls = { lookup: 0, apply: 0, submit: 0 };
window.fixture = {
  calls,
  resolve(result) { pending.shift().resolve(result); },
  reject() { pending.shift().reject(new Error("private fixture diagnostic")); },
};

function Fixture() {
  const [address, setAddress] = useState("relay.invalid:41641");
  const lang = navigator.language.startsWith("ko") ? "ko" : "en";
  const desktopBuild = import.meta.env.RETE_DESKTOP === true;
  const capabilities = tailscaleCapabilities({
    desktopBuild,
    apiKind: desktopBuild ? "desktop" : "web",
    platform: navigator.platform,
    hasLookup: true,
  });
  return createElement("form", {
    className: "form",
    onSubmit(event) { event.preventDefault(); calls.submit++; },
  }, [
    createElement("input", {
      key: "manual",
      "data-testid": "manual-address",
      "aria-label": lang === "ko" ? "중계 주소" : "Relay address",
      value: address,
      onChange: (event) => setAddress(event.target.value),
    }),
    createElement(TailscalePicker, {
      key: address,
      address,
      lang,
      capabilities,
      lookup() {
        calls.lookup++;
        return new Promise((resolve, reject) => pending.push({ resolve, reject }));
      },
      onApply(next) { calls.apply++; setAddress(next); },
    }),
    createElement("button", { key: "save", type: "submit" }, lang === "ko" ? "저장" : "Save"),
  ]);
}

createRoot(document.getElementById("root")).render(createElement(Fixture));
