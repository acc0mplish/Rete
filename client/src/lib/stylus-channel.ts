import { createStylusReceiver } from "./stylus-receiver.ts";
import type { StylusScope } from "./stylus-receiver.ts";
import type { StylusMetadata } from "./stylus-session.ts";
import type { StylusApplicationListener } from "./stylus-application.ts";

export type StylusControllerEndpoint = {
  bind(scope: Omit<StylusScope, "target"> | null): StylusSender | null;
};
export type StylusSender = (frame: StylusMetadata) => boolean;

// Synchronous delivery with one active stroke and one latest snapshot.
// There is no queued backlog or transport outside this closure.
export function createStylusChannel(target: object, listener?: StylusApplicationListener) {
  const receiver = createStylusReceiver(target, listener);
  const controller: StylusControllerEndpoint = {
    bind(scope) {
      const binding = scope && Object.freeze({ ...scope, target });
      receiver.bind(binding);
      return binding && ((frame: StylusMetadata) => receiver.receive(binding, frame));
    },
  };
  return { controller, host: { read: receiver.read } };
}
