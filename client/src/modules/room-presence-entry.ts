export const loadRoomPresenceEntry = import.meta.env.VITE_RETE_ROOM_PRESENCE_SYNTHETIC === "1"
  ? async () => {
      const [stream, component] = await Promise.all([
        import("../lib/room-presence-stream.ts"),
        import("../components/RoomPresence.tsx"),
      ]);
      return { ...stream, ...component };
    }
  : null;
