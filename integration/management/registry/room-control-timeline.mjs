const LIMIT = 64;
const EMPTY = Object.freeze([]);

function append(state, event) {
  if (state.sequence === Number.MAX_SAFE_INTEGER) return false;
  state.events.push(Object.freeze({ sequence: ++state.sequence, ...event }));
  if (state.events.length > LIMIT) state.events.shift();
  return true;
}

export function createRoomControlTimeline(onAdmission) {
  const memberships = new WeakMap();

  return {
    join(membership) {
      memberships.set(membership, {
        actor: Object.freeze({ viewer: membership.viewer, generation: membership.generation }),
        actionSequence: 0,
        sequence: 0,
        events: [],
      });
    },
    transition(previous, next, at, result) {
      if (previous === next) return;
      const from = memberships.get(previous);
      const to = memberships.get(next);
      const event = { kind: "transition", at, from: from?.actor ?? null, to: to?.actor ?? null, result };
      if (from) append(from, event);
      if (to) append(to, event);
    },
    admit(membership, sequence, at, allowed) {
      const state = memberships.get(membership);
      if (!state || !Number.isSafeInteger(sequence) || sequence <= state.actionSequence) return false;
      const result = allowed ? "authorized" : "denied";
      if (!append(state, { kind: "admission", at, actor: state.actor, result })) return false;
      state.actionSequence = sequence;
      onAdmission(membership, at, result);
      return allowed;
    },
    read(membership) {
      const state = memberships.get(membership);
      return state ? Object.freeze(state.events.slice()) : EMPTY;
    },
  };
}
