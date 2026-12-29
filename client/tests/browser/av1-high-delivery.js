import { createAv1HighTransition } from "../../src/lib/av1-high-transition.ts";

export function deliveryTrace() {
  const connection = 1;
  const model = createAv1HighTransition(connection, {
    feature: "1", policy: "allow", profile: "controller",
    ownersEnabled: true, runtimeEligible: true, tier: "free",
  });
  const both = ["av1High", "h264"];
  const trace = [];
  let sequence = 0;
  const send = (kind, fields) => model.sample({ kind, connection, sequence: ++sequence, ...fields });
  const support = (host, decoders = both) => send("support", { decoders, host });
  const bandwidth = (value) => send("bandwidth", { value });
  const response = (kind, attempt, fields = {}) =>
    send(kind, { attempt, codec: "av1High", ...fields });
  function record(step) {
    const { mode, reason, diagnostic, fallbackCodec } = model.status();
    const codec = mode === "color" ? diagnostic.encoderCodec : fallbackCodec;
    trace.push({ step, mode, reason, codec });
  }
  function confirm(attempt) {
    if (!Number.isSafeInteger(attempt)) throw new Error("Missing selection attempt");
    response("approval", attempt);
    response("report", attempt);
  }

  support(["h264"]);
  bandwidth("clear");
  model.select(true);
  record("unsupported-host");
  support(both, ["h264"]);
  model.select(true);
  record("unsupported-decoder");
  support(both);
  const first = model.select(true);
  confirm(first);
  record("color");

  support(["h264"]);
  record("lost-support");
  support(both);
  response("approval", first);
  response("report", first);
  record("restored-with-old-responses");

  const second = model.select(true);
  response("approval", first);
  response("report", second, { connection: 0 });
  record("fresh-selection-with-old-responses");
  confirm(second);
  record("color-after-reselection");

  bandwidth("congested");
  record("congested");
  bandwidth("clear");
  response("approval", second);
  response("report", second);
  record("clear-with-old-responses");

  const third = model.select(true);
  confirm(third);
  response("report", third, { codec: "h264" });
  record("sdr-encoder-report");
  response("report", third);
  record("color-after-congestion");

  model.setPolicy("deny");
  record("revoked");
  model.setPolicy("allow");
  response("approval", third);
  response("report", third);
  record("policy-restored-with-old-responses");
  confirm(model.select(true));
  record("color-after-policy-reselection");
  return trace;
}
