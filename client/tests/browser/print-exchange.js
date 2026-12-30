import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { loadSessionPrint } from "../../src/modules/print-entry";

const context = (localPeerId, remotePeerId) => ({
  syntheticPeers: true,
  scope: { sessionId: "exchange-fixture", localPeerId, remotePeerId, connectionEpoch: 1 },
  gates: {
    includedInBuild: true, enabled: true, organizationAllows: true, entitled: true,
    localSupportsPrint: true, remoteSupportsPrint: true,
  },
});

window.mountPrintHost = async source => {
  const { createPrintResponder } = await loadSessionPrint();
  let authority = context("host", "controller");
  let renders = 0;
  const pdf = Uint8Array.from(atob(source), char => char.charCodeAt(0));
  const responder = createPrintResponder(() => authority, async () => {
    renders++;
    return pdf;
  });
  window.hostPrint = {
    async respond(request) {
      const response = await responder.respond(request, true);
      if (!response) return null;
      return { request: response.request, pdf: Array.from(response.pdf) };
    },
    policy(organizationAllows) {
      if (!organizationAllows) responder.invalidate();
      authority = { ...authority, gates: { ...authority.gates, organizationAllows } };
    },
    changeEpoch(connectionEpoch) {
      responder.invalidate();
      authority = { ...authority, scope: { ...authority.scope, connectionEpoch } };
    },
    renders: () => renders,
  };
};

window.mountPrintController = async () => {
  const { default: Panel, createPrintHandoff } = await loadSessionPrint();
  const root = createRoot(document.getElementById("root"));
  let authority = context("controller", "host");
  let pending;
  let loads = 0;
  let borrowed;
  let url;

  const handoff = createPrintHandoff(() => authority, (request, signal) => new Promise(resolve => {
    loads++;
    pending = { request, resolve };
    signal.addEventListener("abort", () => {
      if (pending?.request === request) pending = undefined;
      resolve(null);
    }, { once: true });
  }), bytes => {
    borrowed = bytes;
    url = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "released.pdf";
    document.body.append(link);
    try {
      link.click();
    } finally {
      link.remove();
    }
    return undefined;
  });
  let reviewToken;
  const load = token => {
    reviewToken = token;
    return handoff.load(token);
  };
  const sink = (bytes, token) => {
    if (!token || token !== reviewToken) throw new Error("Missing review identity");
    return handoff.sink(bytes, token);
  };
  const render = () => root.render(createElement(Panel, {
    lang: "en", context: authority, load, sink,
  }));
  window.controllerPrint = {
    loads: () => loads,
    request: () => pending?.request,
    async deliver(response) {
      const current = pending;
      pending = undefined;
      current.resolve(response && { request: response.request, pdf: Uint8Array.from(response.pdf) });
      await new Promise(resolve => setTimeout(resolve, 0));
    },
    changeEpoch(connectionEpoch) {
      handoff.invalidate();
      authority = { ...authority, scope: { ...authority.scope, connectionEpoch } };
      render();
    },
    withdraw() {
      authority = { ...authority, gates: { ...authority.gates, entitled: false } };
    },
    restore() {
      handoff.invalidate();
      authority = {
        ...authority, gates: { ...authority.gates, entitled: true },
      };
      render();
    },
    cleared: () => borrowed?.every(byte => byte === 0),
    cleanup: () => URL.revokeObjectURL(url),
  };
  render();
};
