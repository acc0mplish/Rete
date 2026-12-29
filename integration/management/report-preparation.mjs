import { probePlatform } from './probe-platform.mjs';
import { currentRelayObservation, readRelaySnapshot } from './relay-snapshot.mjs';

export function createReportPreparation({ binding, os, version, frontendBuild, preflightProbe, relay, send }) {
  const { id, generation } = binding;
  return async function prepareReport(sequence, desktopBuild, features) {
    const body = { id, generation, sequence, os, version: desktopBuild?.version ?? version };
    if (features) body.features = features;
    if (frontendBuild) body.frontendBuild = frontendBuild;
    if (desktopBuild) body.desktopBuild = desktopBuild;
    if (preflightProbe) body.preflight = await probePlatform(os, preflightProbe);

    if (relay === undefined) return { body, transmit: send };
    const sample = await readRelaySnapshot(relay, binding);
    const transmit = (url, tls, report, signal) => {
      const observation = currentRelayObservation(sample);
      return send(url, tls, observation ? { ...report, relayObservation: observation } : report, signal);
    };
    return { body, transmit };
  };
}
