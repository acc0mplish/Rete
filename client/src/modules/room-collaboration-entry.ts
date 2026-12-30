import { isRoomViewer, roomGatesAllow } from "../lib/room-gates.ts";
import type { RoomGates, RoomMembership } from "../lib/room-gates.ts";

type PreviewRole = "host" | "attendee";
type PreviewAccess = Readonly<{ role: PreviewRole; gates: RoomGates }>;
type Presence = typeof import("../components/RoomPresence.tsx").RoomPresence;
type AttendeePresenceProps = Omit<Parameters<Presence>[0], "perspective" | "hostSnapshot" | "onErase"> & {
  perspective: RoomMembership;
};

// Read current, trusted local preview access on each call. Components retain their own data boundaries.
export async function loadRoomCollaborationPreview(readAccess: () => PreviewAccess | null | undefined) {
  if (import.meta.env.VITE_RETE_ROOM_COLLABORATION_SYNTHETIC === "1") {
    const access = readAccess();
    const role = access?.role;
    if (!access || (role !== "host" && role !== "attendee") || !roomGatesAllow(access.gates)) return null;

    function stillAllowed() {
      const current = readAccess();
      return !!current && current.role === role && roomGatesAllow(current.gates);
    }

    if (role === "host") {
      const [{ RoomView }, { RoomConsent }, { RoomPresence }, { RoomControlTimeline }] = await Promise.all([
        import("../components/RoomView.tsx"),
        import("../components/RoomConsent.tsx"),
        import("../components/RoomPresence.tsx"),
        import("../components/RoomControlTimeline.tsx"),
      ]);
      return stillAllowed() ? { role, RoomView, RoomConsent, RoomPresence, RoomControlTimeline } as const : null;
    }

    const [{ RoomDisplay }, { RoomPresence }, { createElement }] = await Promise.all([
      import("../components/RoomDisplay.tsx"),
      import("../components/RoomPresence.tsx"),
      import("react"),
    ]);
    if (!stillAllowed()) return null;

    function AttendeeRoomPresence(props: AttendeePresenceProps) {
      const { perspective } = props;
      if (perspective?.scope !== "view-only" || !isRoomViewer(perspective.viewer)) return null;
      return createElement(RoomPresence, { ...props, perspective, hostSnapshot: undefined, onErase: undefined });
    }

    return { role, RoomDisplay, RoomPresence: AttendeeRoomPresence } as const;
  }
  return null;
}
