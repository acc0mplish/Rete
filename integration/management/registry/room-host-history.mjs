const LIMIT = 64;

export function createRoomHostHistory() {
  const active = new Map();
  const events = [];
  let sequence = 0;
  let ended = false;

  function append(at, event) {
    if (ended || sequence === Number.MAX_SAFE_INTEGER) return;
    events.push(Object.freeze({ sequence: ++sequence, at, ...event }));
    if (events.length > LIMIT) events.shift();
  }

  function leave(membership, at, result) {
    const actor = active.get(membership);
    if (!actor) return;
    active.delete(membership);
    append(at, { kind: "leave", actor, result });
  }

  return {
    enter(membership, at) {
      const actor = Object.freeze({ viewer: membership.viewer, generation: membership.generation });
      active.set(membership, actor);
      append(at, { kind: "entry", actor, result: "joined" });
    },
    leave,
    transition(previous, next, at, result) {
      const from = active.get(previous) ?? null;
      const to = active.get(next) ?? null;
      if (from !== to) append(at, { kind: "transition", from, to, result });
    },
    admission(membership, at, result) {
      const actor = active.get(membership);
      if (actor) append(at, { kind: "admission", actor, result });
    },
    demote(at) {
      append(at, { kind: "demotion", result: "demoted" });
    },
    end(at, result) {
      for (const membership of active.keys()) leave(membership, at, result);
      append(at, { kind: "end", result });
      ended = true;
    },
    read() {
      return Object.freeze(events.slice());
    },
  };
}

export function snapshotRoomReaders(members, incumbent, candidate, slot, resolve, isClosed, onError) {
  try {
    // Resolve the incumbent last so a peer lookup cannot silently unbind it.
    const ordered = [...members].sort(([a], [b]) => Number(a === incumbent) - Number(b === incumbent));
    const accepted = !candidate || (!members.has(slot) && resolve(slot).reader === candidate);
    const resolved = ordered.map(([viewer, reader]) => ({
      viewer, reader, current: isClosed() ? {} : resolve(viewer),
    }));
    if (isClosed()) return;
    return Object.freeze({
      accepted: accepted && (!candidate || candidate.snapshot().cause === null),
      members: Object.freeze(resolved.map(({ viewer, reader, current }) => {
        const cause = current.reader === reader ? reader.snapshot().cause :
          current.inactive === reader ? current.cause : null;
        return Object.freeze({
          viewer, reader,
          valid: current.reader === reader && cause === null,
          auditReason: readerLossReason(current.reader !== undefined && current.reader !== reader, cause),
        });
      })),
    });
  } catch {
    onError();
  }
}

export function readerLossReason(replaced, cause) {
  if (replaced || cause === "replaced") return "replaced";
  if (cause === "revoked") return "revoked";
  if (cause === "disconnected") return "departed";
  return "reader-invalidated";
}
