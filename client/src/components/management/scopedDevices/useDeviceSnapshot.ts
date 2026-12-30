import { useCallback, useLayoutEffect, useRef, useState } from "react";
import {
  deviceSnapshotDeadline, inspectDeviceSnapshot, type DeviceCommand, type DeviceSnapshot, type DeviceTransport,
} from "../../../../management/scopedDevices/model.ts";
import type { ManagementSession } from "../contracts.ts";

type Status = "loading" | "ready" | "expired" | "invalid" | "login" | "denied" | "missing" | "conflict" | "unavailable";
type Result = { status: Exclude<Status, "ready"> } |
  { status: "ready"; snapshot: DeviceSnapshot; action: DeviceCommand["action"] };

function failureStatus(error: unknown): Exclude<Status, "ready"> {
  const status = error && typeof error === "object" && "status" in error ? error.status : undefined;
  switch (status) {
    case 400: return "invalid";
    case 401: return "login";
    case 403: return "denied";
    case 404: return "missing";
    case 409: return "conflict";
    default: return "unavailable";
  }
}

export function useDeviceSnapshot(transport: DeviceTransport, session: ManagementSession) {
  const active = useRef<AbortController | null>(null);
  const current = useRef<Result | null>(null);
  const [state, setState] = useState<{ transport: DeviceTransport; session: ManagementSession; result: Result }>();

  const publish = useCallback((result: Result) => {
    current.current = result;
    setState({ transport, session, result });
  }, [transport, session]);

  const request = useCallback(async (command: DeviceCommand) => {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    publish({ status: "loading" });
    try {
      const value = await transport.request(command, controller.signal);
      if (active.current !== controller) return;
      const result = inspectDeviceSnapshot(value, session, command, Date.now());
      publish(result.status === "ready" ? { ...result, action: command.action } : result);
    } catch (error) {
      if (active.current === controller) publish({ status: failureStatus(error) });
    } finally {
      if (active.current === controller) active.current = null;
    }
  }, [publish, session, transport]);

  useLayoutEffect(() => {
    void request({ action: "list", query: "" });
    return () => {
      active.current?.abort();
      active.current = null;
      current.current = null;
    };
  }, [request]);

  const result: Result = state?.transport === transport && state.session === session
    ? state.result : { status: "loading" };
  useLayoutEffect(() => {
    if (result.status !== "ready") return;
    const deadline = deviceSnapshotDeadline(result.snapshot);
    let timer: number | undefined;
    function checkExpiry() {
      window.clearTimeout(timer);
      if (current.current !== result) return;
      const remaining = deadline - Date.now();
      if (remaining > 0) timer = window.setTimeout(checkExpiry, remaining);
      else publish({ status: "expired" });
    }
    checkExpiry();
    window.addEventListener("focus", checkExpiry);
    document.addEventListener("visibilitychange", checkExpiry);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", checkExpiry);
      document.removeEventListener("visibilitychange", checkExpiry);
    };
  }, [publish, result]);

  function open(command: Exclude<DeviceCommand, { action: "list" }>) {
    if (result.status !== "ready" || current.current !== result) return;
    if (Date.now() >= deviceSnapshotDeadline(result.snapshot)) {
      publish({ status: "expired" });
      return;
    }
    if (command.action === "export" ? result.snapshot.canExport :
      result.action === "list" && result.snapshot.rows.some(row => row.id === command.id)) {
      void request(command);
    }
  }

  return {
    result: result.status === "ready" && Date.now() >= deviceSnapshotDeadline(result.snapshot)
      ? { status: "expired" } as const : result,
    search: (query: string) => { void request({ action: "list", query }); },
    open,
  };
}
