import type { TeamTransport } from "../organizationTeam/model.ts";
import type { DeviceTransport } from "../scopedDevices/model.ts";
import type { WorkspaceDuty } from "./synthetic-duties.ts";
import {
  bindWorkspace, checkDevices, checkTeam, checkWorkspaceDuty, directoryDeadline, dutySession, endsWorkspace,
  initialDevices, readDeviceCommand, workspaceDeadline,
} from "./model.ts";

export function createWorkspaceAccess(
  teams: TeamTransport, devices: DeviceTransport, onEnded: () => void, duty?: WorkspaceDuty,
  onDeadlineShortened?: () => void,
) {
  const legacy = arguments.length === 3;
  const lifetime = new AbortController();
  let expiresAt = Infinity;

  function close() {
    lifetime.abort();
  }

  function end() {
    if (lifetime.signal.aborted) return;
    close();
    onEnded();
  }

  function checkExpiry() {
    if (lifetime.signal.aborted) return 0;
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) end();
    return remaining;
  }

  async function run<T>(caller: AbortSignal | undefined, request: (signal: AbortSignal) => Promise<T>): Promise<T> {
    checkExpiry();
    const timeout = AbortSignal.timeout(5000);
    const signal = AbortSignal.any(caller ? [lifetime.signal, caller, timeout] : [lifetime.signal, timeout]);
    try {
      signal.throwIfAborted();
      const result = await request(signal);
      checkExpiry();
      signal.throwIfAborted();
      return result;
    } catch (error) {
      // Panel requests must discard late failures too. Startup preserves the refusal that ended access.
      if (caller) signal.throwIfAborted();
      if (!caller?.aborted && endsWorkspace(error)) end();
      throw error;
    }
  }

  async function open() {
    const binding = await run(undefined, async () => {
      const openedAt = Date.now();
      const seat = legacy ? undefined : checkWorkspaceDuty(duty, openedAt);
      if (seat) directoryDeadline(seat.directorySyncedAt, openedAt);
      const session = seat && dutySession(seat);
      const allowExport = seat?.duty !== "devices";
      const [teamSnapshot, deviceSnapshot] = await Promise.all([
        seat?.duty === "devices" ? undefined : run(undefined, async signal => {
          const value = await teams.load(signal);
          signal.throwIfAborted();
          return checkTeam(value, Date.now(), session);
        }),
        seat?.duty === "roster" ? undefined : run(undefined, async signal => {
          const value = await devices.request(initialDevices, signal);
          signal.throwIfAborted();
          return checkDevices(value, initialDevices, Date.now(), session, allowExport);
        }),
      ]);
      const now = Date.now();
      if (seat && session) {
        const syncedAt = Math.min(seat.directorySyncedAt, teamSnapshot?.directorySyncedAt ?? Infinity,
          deviceSnapshot?.directorySyncedAt ?? Infinity);
        return { ...workspaceDeadline(session, syncedAt, now), duty: seat.duty };
      }
      if (!teamSnapshot || !deviceSnapshot) throw { status: 409 };
      return { ...bindWorkspace(teamSnapshot, deviceSnapshot, now), duty: "admin" as const };
    }).catch(error => {
      close();
      throw error;
    });
    lifetime.signal.throwIfAborted();
    expiresAt = Math.min(expiresAt, binding.expiresAt);
    const { session, duty: openedDuty } = binding;

    function renew(syncedAt: number, now: number) {
      const deadline = directoryDeadline(syncedAt, now);
      if (deadline < expiresAt) {
        expiresAt = deadline;
        onDeadlineShortened?.();
      }
    }

    const guardedTeams: TeamTransport = {
      load: caller => run(caller, async signal => {
        if (openedDuty === "devices") throw { status: 403 };
        const value = await teams.load(signal);
        signal.throwIfAborted();
        const now = Date.now();
        renew(checkTeam(value, now, session).directorySyncedAt, now);
        return value;
      }),
      save: (command, caller) => run(caller, async signal => {
        if (openedDuty === "devices") throw { status: 403 };
        if (command.organizationId !== session.organization.id || command.principalId !== session.principal.id ||
            command.scopeRevision !== session.scopeRevision) throw { status: 409 };
        const value = await teams.save(command, signal);
        signal.throwIfAborted();
        const now = Date.now();
        renew(checkTeam(value, now, session).directorySyncedAt, now);
        return value;
      }),
    };
    const guardedDevices: DeviceTransport = {
      request: (command, caller) => run(caller, async signal => {
        if (openedDuty === "roster") throw { status: 403 };
        const allowExport = openedDuty === "admin";
        const request = allowExport ? command : readDeviceCommand(command);
        const value = await devices.request(request, signal);
        signal.throwIfAborted();
        const now = Date.now();
        const snapshot = checkDevices(value, request, now, session, allowExport);
        renew(snapshot.directorySyncedAt, now);
        return allowExport ? value : snapshot;
      }),
    };
    return { session, teams: guardedTeams, devices: guardedDevices, end, duty: openedDuty };
  }

  return { open, close, end, checkExpiry };
}
