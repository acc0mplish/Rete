import { useLayoutEffect, useRef, useState } from "react";
import {
  readTeamSnapshot, validTeamAlias, type TeamCommand, type TeamSnapshot, type TeamTransport,
} from "../../../../management/organizationTeam/model.ts";
import { canReviewOrganization, organizationAccessMaxAge } from "../../../../management/organizationAccess.ts";
import type { ManagementSession } from "../contracts.ts";

const expiresAt = (snapshot: TeamSnapshot) => snapshot.directorySyncedAt + organizationAccessMaxAge;

type Status = "loading" | "ready" | "saving" | "saved" | "expired" | "conflict" | "login" | "denied" | "unavailable";
type TeamState = { status: Status; snapshot?: TeamSnapshot };

function failureStatus(error: unknown): Status {
  const status = error && typeof error === "object" && "status" in error ? error.status : undefined;
  switch (status) {
    case 401: return "login";
    case 403: return "denied";
    case 409: return "conflict";
    default: return "unavailable";
  }
}

function allowed(snapshot: TeamSnapshot, command: TeamCommand, session: ManagementSession): boolean {
  if (!canReviewOrganization(session) || snapshot.organizationId !== session.organization.id ||
      snapshot.principalId !== session.principal.id || snapshot.scopeRevision !== session.scopeRevision ||
      command.organizationId !== snapshot.organizationId || command.principalId !== snapshot.principalId ||
      command.scopeRevision !== snapshot.scopeRevision || command.version !== snapshot.version) return false;
  const row = snapshot.rows.find(candidate => candidate.id === command.memberId);
  if (!row) return false;
  if (command.action === "assign") {
    return snapshot.canAssign && command.teamId !== row.teamId &&
      (command.teamId === null || row.eligibleTeamIds.includes(command.teamId));
  }
  return command.action === "edit" && snapshot.canEdit && command.alias !== row.alias &&
    (command.alias === null || validTeamAlias(command.alias));
}

function confirmsChange(snapshot: TeamSnapshot, command: TeamCommand): boolean {
  const row = snapshot.rows.find(candidate => candidate.id === command.memberId);
  return snapshot.version !== command.version && row !== undefined &&
    (command.action === "assign" ? row.teamId === command.teamId : row.alias === command.alias);
}

export function useTeamSnapshot(transport: TeamTransport, session: ManagementSession) {
  const [state, setState] = useState<TeamState>({ status: "loading" });
  const active = useRef<AbortController | null>(null);
  const [reloadCount, setReloadCount] = useState(0);

  const current = useRef<TeamState | null>(null);

  function publish(next: TeamState) {
    current.current = next;
    setState(next);
  }

  useLayoutEffect(() => {
    const request = new AbortController();
    active.current = request;
    publish({ status: "loading" });
    void (async () => {
      try {
        const raw = await transport.load(request.signal);
        if (request.signal.aborted) return;
        const now = Date.now();
        const snapshot = readTeamSnapshot(raw, session, now);
        if (!snapshot) publish({ status: "unavailable" });
        else if (now >= expiresAt(snapshot)) publish({ status: "expired" });
        else publish({ status: "ready", snapshot });
      } catch (error) {
        if (!request.signal.aborted) publish({ status: failureStatus(error) });
      } finally {
        if (active.current === request) active.current = null;
      }
    })();
    return () => {
      current.current = null;
      active.current?.abort();
      active.current = null;
    };
  }, [transport, session, reloadCount]);

  const snapshot = state.snapshot;
  useLayoutEffect(() => {
    if (!snapshot) return;
    const deadline = expiresAt(snapshot);
    let timer: number | undefined;
    function checkExpiry() {
      window.clearTimeout(timer);
      if (current.current?.snapshot !== snapshot) return;
      const remaining = deadline - Date.now();
      if (remaining > 0) {
        timer = window.setTimeout(checkExpiry, remaining);
        return;
      }
      active.current?.abort();
      active.current = null;
      publish({ status: "expired" });
    }
    checkExpiry();
    window.addEventListener("focus", checkExpiry);
    document.addEventListener("visibilitychange", checkExpiry);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", checkExpiry);
      document.removeEventListener("visibilitychange", checkExpiry);
    };
  }, [snapshot]);

  function reload() {
    if (current.current !== state || active.current || state.status === "login" || state.status === "denied") return;
    publish({ status: "loading" });
    setReloadCount(count => count + 1);
  }

  async function save(command: TeamCommand) {
    if (!snapshot || current.current !== state || active.current ||
        (state.status !== "ready" && state.status !== "saved") || !allowed(snapshot, command, session)) return;
    if (Date.now() >= expiresAt(snapshot)) {
      publish({ status: "expired" });
      return;
    }
    const request = new AbortController();
    active.current = request;
    publish({ status: "saving", snapshot });
    try {
      const raw = await transport.save(command, request.signal);
      if (request.signal.aborted) return;
      const now = Date.now();
      const updated = readTeamSnapshot(raw, session, now);
      if (now >= expiresAt(snapshot) || (updated && now >= expiresAt(updated))) {
        publish({ status: "expired" });
      } else if (updated && confirmsChange(updated, command)) {
        publish({ status: "saved", snapshot: updated });
      } else {
        publish({ status: "unavailable" });
      }
    } catch (error) {
      if (!request.signal.aborted) publish({ status: failureStatus(error) });
    } finally {
      if (active.current === request) active.current = null;
    }
  }

  if (snapshot && Date.now() >= expiresAt(snapshot)) return { status: "expired" as const, snapshot: undefined, reload, save };
  return { status: state.status, snapshot: state.status === "saving" ? undefined : snapshot, reload, save };
}
