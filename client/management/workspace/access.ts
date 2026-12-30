import type { TeamTransport } from "../organizationTeam/model.ts";
import type { DeviceTransport } from "../scopedDevices/model.ts";
import { bindWorkspace, checkDevices, checkTeam, endsWorkspace, initialDevices } from "./model.ts";

export function createWorkspaceAccess(teams: TeamTransport, devices: DeviceTransport, onEnded: () => void) {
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
      if (caller) lifetime.signal.throwIfAborted();
      if (!caller?.aborted && endsWorkspace(error)) end();
      throw error;
    }
  }

  async function open() {
    const binding = await run(undefined, async () => {
      const [teamSnapshot, deviceSnapshot] = await Promise.all([
        run(undefined, async signal => {
          const value = await teams.load(signal);
          signal.throwIfAborted();
          return checkTeam(value, Date.now());
        }),
        run(undefined, async signal => {
          const value = await devices.request(initialDevices, signal);
          signal.throwIfAborted();
          return checkDevices(value, initialDevices, Date.now());
        }),
      ]);
      return bindWorkspace(teamSnapshot, deviceSnapshot, Date.now());
    }).catch(error => {
      close();
      throw error;
    });
    lifetime.signal.throwIfAborted();
    expiresAt = binding.expiresAt;
    const { session } = binding;

    const guardedTeams: TeamTransport = {
      load: caller => run(caller, async signal => {
        const value = await teams.load(signal);
        signal.throwIfAborted();
        checkTeam(value, Date.now(), session);
        return value;
      }),
      save: (command, caller) => run(caller, async signal => {
        if (command.organizationId !== session.organization.id || command.principalId !== session.principal.id ||
            command.scopeRevision !== session.scopeRevision) throw { status: 409 };
        const value = await teams.save(command, signal);
        signal.throwIfAborted();
        checkTeam(value, Date.now(), session);
        return value;
      }),
    };
    const guardedDevices: DeviceTransport = {
      request: (command, caller) => run(caller, async signal => {
        const value = await devices.request(command, signal);
        signal.throwIfAborted();
        checkDevices(value, command, Date.now(), session);
        return value;
      }),
    };
    return { session, teams: guardedTeams, devices: guardedDevices, end };
  }

  return { open, close, end, checkExpiry };
}
