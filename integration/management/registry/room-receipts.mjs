const HISTORY_LIMIT = 32;

export function createRoomReceipts() {
  const entries = [];

  return {
    record(event, generation) {
      if (entries.length === HISTORY_LIMIT) entries.shift();
      entries.push(Object.freeze({ event, generation }));
    },
    read: () => Object.freeze(entries.slice()),
  };
}
