import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { loadSessionPrint } from "../../src/modules/print-entry";

function syntheticPdf() {
  const stream = "BT /F1 18 Tf 24 80 Td (Synthetic PDF) Tj ET\n";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 120] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
  ];
  let pdf = "%PDF-1.7\n";
  const offsets = objects.map((body, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  return new TextEncoder().encode(pdf + `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}

const pdf = syntheticPdf();
const root = createRoot(document.getElementById("root"));
const lang = navigator.language.startsWith("ko") ? "ko" : "en";
const requests = [];
const outputs = [];
let context = {
  syntheticPeers: true,
  scope: { sessionId: "fixture-session", localPeerId: "fixture-local", remotePeerId: "fixture-remote", connectionEpoch: 1 },
  gates: {
    includedInBuild: true, enabled: true, organizationAllows: true, entitled: true,
    localSupportsPrint: true, remoteSupportsPrint: true,
  },
};

const load = () => new Promise(resolve => requests.push(resolve));
const sink = bytes => {
  if (bytes.length !== pdf.length || !bytes.every((byte, index) => byte === pdf[index])) {
    throw new Error("Unexpected synthetic PDF bytes");
  }
  outputs.push(bytes);
  return undefined;
};

window.print = () => { throw new Error("Unexpected OS print"); };

void loadSessionPrint?.().then(({ default: Panel }) => {
  const render = () => root.render(createElement(Panel, { lang, context, load, sink }));
  window.sessionPrintFixture = {
    policy(allowed) {
      context = { ...context, gates: { ...context.gates, organizationAllows: allowed } };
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
    complete(index, valid = true) {
      requests[index](valid ? pdf : null);
    },
    audit() {
      return {
        requests: requests.length, copies: outputs.length, bytes: pdf.length,
        cleared: outputs.every(bytes => bytes.every(byte => byte === 0)),
      };
    },
  };
  render();
});
