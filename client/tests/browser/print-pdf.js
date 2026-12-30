import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { loadSessionPrint } from "../../src/modules/print-entry";

window.mountPrintPdf = async (source) => {
  const { default: Panel } = await loadSessionPrint();
  const pdf = Uint8Array.from(atob(source), byte => byte.charCodeAt(0));
  const root = createRoot(document.getElementById("root"));
  let context = {
    syntheticPeers: true,
    scope: { sessionId: "fixture", localPeerId: "local", remotePeerId: "target-a", connectionEpoch: 1 },
    gates: {
      includedInBuild: true, enabled: true, organizationAllows: false, entitled: true,
      localSupportsPrint: true, remoteSupportsPrint: true,
    },
  };
  const loads = [];
  const borrowed = [];
  let failOutput = false;
  let nativeCalls = 0;
  window.print = () => {
    nativeCalls++;
    throw new Error("Native printing is forbidden");
  };

  const load = () => new Promise(resolve => loads.push(resolve));
  const sink = bytes => {
    borrowed.push(bytes);
    if (failOutput) {
      failOutput = false;
      throw new Error("Synthetic sink failure");
    }
    const url = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "released.pdf";
    document.body.append(link);
    try {
      link.click();
    } finally {
      link.remove();
      // Hold the immutable Blob until Chrome signals download completion.
      window.printPdf.releaseUrl = () => URL.revokeObjectURL(url);
    }
    return undefined;
  };
  const render = () => root.render(createElement(Panel, { lang: "en", context, load, sink }));
  window.printPdf = {
    policy(organizationAllows) {
      context = { ...context, gates: { ...context.gates, organizationAllows } };
      render();
    },
    entitled(allowed) {
      context = { ...context, gates: { ...context.gates, entitled: allowed } };
      render();
    },
    gate(name, allowed) {
      context = { ...context, gates: { ...context.gates, [name]: allowed } };
      render();
    },
    changeTarget(remotePeerId) {
      context = { ...context, scope: { ...context.scope, remotePeerId } };
      render();
    },
    async complete(index) {
      loads[index](pdf);
      // Drain the queue's Promise continuations before checking the UI.
      await new Promise(resolve => setTimeout(resolve, 0));
    },
    failNextOutput() {
      failOutput = true;
    },
    audit() {
      return {
        loads: loads.length, attempts: borrowed.length,
        cleared: borrowed.every(bytes => bytes.every(byte => byte === 0)), nativeCalls,
      };
    },
  };
  render();
};
