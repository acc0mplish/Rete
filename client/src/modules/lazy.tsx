// Lazy component wrappers backed by the generated module route table (M0-25).
// Existing screens import these wrappers instead of module entry files so the
// actual module UI stays in its own chunk.
import { Suspense, lazy, type ComponentType } from "react";
import type { ExtensionPosition } from "../lib/api.ts";
import type { RemoteSession } from "../lib/session.ts";
import { loadModuleEntry, type AppRemoteEntry, type DisplayExtensionEntry } from "./runtime.ts";

function lazyExport<T extends ComponentType<any>>(load: () => Promise<T>): T {
  return lazy(async () => ({ default: await load() })) as unknown as T;
}

const Picker = lazyExport(
  () => loadModuleEntry<DisplayExtensionEntry>("display.extension").then((entry) => entry.ExtensionPositionPicker),
);

export function ExtensionPositionPicker(props: {
  value?: ExtensionPosition;
  disabled: boolean;
  onChange: (position: ExtensionPosition) => void;
}) {
  return (
    <Suspense fallback={null}>
      <Picker {...props} />
    </Suspense>
  );
}

const PickerApp = lazyExport(
  () => loadModuleEntry<AppRemoteEntry>("app.remote").then((entry) => entry.ApplicationPicker),
);
const StatusApp = lazyExport(
  () => loadModuleEntry<AppRemoteEntry>("app.remote").then((entry) => entry.ApplicationStatus),
);
const DetachedApp = lazyExport(
  () => loadModuleEntry<AppRemoteEntry>("app.remote").then((entry) => entry.DetachedApplication),
);

export function ApplicationPicker({ s }: { s: RemoteSession }) {
  return (
    <Suspense fallback={null}>
      <PickerApp s={s} />
    </Suspense>
  );
}

export function ApplicationStatus({ s }: { s: RemoteSession }) {
  return (
    <Suspense fallback={null}>
      <StatusApp s={s} />
    </Suspense>
  );
}

export function DetachedApplication({ s }: { s: RemoteSession }) {
  return (
    <Suspense fallback={null}>
      <DetachedApp s={s} />
    </Suspense>
  );
}
