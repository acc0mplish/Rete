import {
  filterSyntheticSerialDevices, readUsbMeasurement,
  type UsbDeviceStatus, type UsbMeasurement,
} from "./usb-passthrough.ts";

export const unsupportedUsbKinds = [
  "securityKey", "dongle", "storage", "hid", "composite", "isochronous", "unknownDevice",
] as const;

const gateReasons = {
  policyAllows: "policyDenied",
  featureEnabled: "featureDisabled",
  runtimeEnabled: "runtimeDisabled",
  freeTier: "freeTierRequired",
  controllerSupported: "unsupportedPeer",
  hostSupported: "unsupportedPeer",
  auditAvailable: "auditUnavailable",
} as const;

type Gate = keyof typeof gateReasons;
export type SerialPreviewGates = Readonly<Record<Gate, boolean>>;
const gates = Object.keys(gateReasons) as Gate[];

type GateReason = (typeof gateReasons)[Gate];
type DeviceReason = (typeof unsupportedUsbKinds)[number];

type Attachment =
  | { readonly generation: symbol; readonly state: "pending" | "revoked" }
  | { readonly generation: symbol; readonly state: "active"; readonly measurement?: UsbMeasurement };

export interface SerialPreviewState {
  readonly session: string;
  readonly gates: SerialPreviewGates;
  readonly attachment?: Attachment;
  readonly rejectedDevice?: DeviceReason;
}

export type SerialPreviewEvent =
  | { type: "session"; session: string }
  | { type: "gates"; gates: SerialPreviewGates }
  | { type: "attach"; device: unknown }
  | { type: "approve" | "unplug" | "revoke"; generation: symbol }
  | { type: "sample"; generation: symbol; measurement: unknown };

export function createSerialPreview(session: string, gates: SerialPreviewGates): SerialPreviewState {
  return { session, gates: { ...gates } };
}

function blockedReason(values: SerialPreviewGates): GateReason | undefined {
  const blocked = gates.find(gate => values[gate] !== true);
  return blocked && gateReasons[blocked];
}

function unsupportedReason(device: unknown): DeviceReason {
  const kind = typeof device === "object" && device !== null && Object.hasOwn(device, "kind") &&
    "kind" in device ? device.kind : undefined;
  return unsupportedUsbKinds.find(candidate => candidate === kind) ?? "unknownDevice";
}

export function serialPreviewStatus(state: SerialPreviewState): UsbDeviceStatus {
  const reason = state.rejectedDevice ?? blockedReason(state.gates);
  if (reason) return { state: "rejected", reason };
  const attachment = state.attachment;
  if (attachment?.state === "active") {
    return { state: "active", measurement: attachment.measurement };
  }
  return { state: attachment?.state ?? "disconnected" };
}

export function canAttachSerialPreview(state: SerialPreviewState): boolean {
  return !state.attachment && blockedReason(state.gates) === undefined;
}

export function updateSerialPreview(state: SerialPreviewState, event: SerialPreviewEvent): SerialPreviewState {
  const { attachment } = state;
  switch (event.type) {
    case "session":
      return event.session === state.session ? state : createSerialPreview(event.session, state.gates);
    case "gates":
      if (gates.every(gate => state.gates[gate] === event.gates[gate])) return state;
      return {
        ...state,
        gates: { ...event.gates },
        attachment: attachment && { generation: attachment.generation, state: "revoked" },
      };
    case "attach":
      if (attachment) return state;
      if (filterSyntheticSerialDevices([event.device]).length === 0) {
        return { ...state, rejectedDevice: unsupportedReason(event.device) };
      }
      if (blockedReason(state.gates)) return { ...state, rejectedDevice: undefined };
      return {
        ...state, rejectedDevice: undefined,
        attachment: { generation: Symbol("serial attachment"), state: "pending" },
      };
  }

  if (!attachment || attachment.generation !== event.generation) return state;
  switch (event.type) {
    case "unplug":
      return { ...state, attachment: undefined };
    case "revoke":
      return { ...state, attachment: { generation: attachment.generation, state: "revoked" } };
    case "approve":
      if (attachment.state !== "pending" || blockedReason(state.gates)) return state;
      return { ...state, attachment: { generation: attachment.generation, state: "active" } };
    case "sample": {
      if (attachment.state !== "active" || blockedReason(state.gates)) return state;
      const measurement = readUsbMeasurement(event.measurement);
      return measurement ? { ...state, attachment: { ...attachment, measurement } } : state;
    }
  }
}
