import { readDesktopBuild, readFrontendBuild } from './build-manifest.mjs';
import { currentLinuxDesktop, linuxDesktopSource, readLinuxDesktopSnapshot } from './linux-desktop-snapshot.mjs';
import { probePlatform, validatePreflightProbe } from './probe-platform.mjs';
import { currentRelayObservation, readRelaySnapshot } from './relay-snapshot.mjs';
import { currentTrustObservation, readTrustSnapshot } from './trust-snapshot.mjs';

export async function readReportSources(config, { os, once, watchOnce, hostStream }) {
  const linuxDesktop = linuxDesktopSource(config, hostStream);
  const hasProbe = Object.hasOwn(config, 'preflightProbe');
  const hasFrontendManifest = Object.hasOwn(config, 'frontendManifest');
  const hasDesktopManifest = Object.hasOwn(config, 'desktopManifest');
  if (linuxDesktop !== undefined && (once !== true || watchOnce || !hasProbe || !hasDesktopManifest)) {
    throw new Error('Invalid reporter configuration');
  }
  const frontendManifest = hasFrontendManifest ? config.frontendManifest : undefined;
  const desktopManifest = hasDesktopManifest ? config.desktopManifest : undefined;
  const preflightProbe = hasProbe ? await validatePreflightProbe(config.preflightProbe) : undefined;
  const frontendBuild = hasFrontendManifest ? await readFrontendBuild(frontendManifest) : undefined;
  const desktopBuild = hasDesktopManifest ? await readDesktopBuild(desktopManifest, os) : undefined;
  if (linuxDesktop !== undefined && (desktopBuild.os !== 'linux' || desktopBuild.profile !== 'full')) {
    throw new Error('Invalid Linux desktop build manifest');
  }
  return { linuxDesktop, preflightProbe, frontendBuild, desktopBuild };
}

export function createReportPreparation({
  binding, os, version, frontendBuild, preflightProbe, relay, trust, linuxDesktop, send,
}) {
  const { id, generation } = binding;
  return async function prepareReport(sequence, desktopBuild, features) {
    const body = { id, generation, sequence, os, version: desktopBuild?.version ?? version };
    if (features) body.features = features;
    if (frontendBuild) body.frontendBuild = frontendBuild;
    if (desktopBuild) body.desktopBuild = desktopBuild;
    if (preflightProbe) body.preflight = await probePlatform(os, preflightProbe);

    if (relay === undefined && trust === undefined && linuxDesktop === undefined) {
      return { body, transmit: send };
    }
    const relaySample = relay === undefined ? undefined : await readRelaySnapshot(relay, binding);
    const trustSample = trust === undefined ? undefined : await readTrustSnapshot(trust, binding);
    const desktopSample = linuxDesktop === undefined ? undefined
      : await readLinuxDesktopSnapshot(linuxDesktop, { ...binding, version: body.version });
    const transmit = (url, tls, report, signal) => {
      const observation = currentRelayObservation(relaySample);
      const trustObservation = currentTrustObservation(trustSample);
      const desktop = desktopSample === undefined ? undefined : currentLinuxDesktop(desktopSample);
      let outbound = observation ? { ...report, relayObservation: observation } : report;
      if (trustObservation) outbound = { ...outbound, trustObservation };
      if (!desktop) return send(url, tls, outbound, signal);

      const withDesktop = { ...outbound, preflight: { ...outbound.preflight, ...desktop.preflight } };
      if (desktop.features) {
        delete withDesktop.desktopBuild;
        withDesktop.features = desktop.features;
      }
      return send(url, tls, withDesktop, signal);
    };
    return { body, transmit };
  };
}
