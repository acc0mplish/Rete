export const loadRoomTextEntry = import.meta.env.VITE_RETE_ROOM_TEXT === "1"
  ? async () => {
      const [{ RoomTextPeer }, { openRoomTextHost }, { connectRoomTextPeer }, { takePresentation }] = await Promise.all([
        import("../components/RoomTextPeer.tsx"),
        import("../lib/room-text-channel.ts"),
        import("../lib/room-text-peer.ts"),
        import("../lib/room-text-approval.ts"),
      ]);
      return { RoomTextPeer, openRoomTextHost, connectRoomTextPeer, takePresentation };
    }
  : null;
