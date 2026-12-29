/** In-memory queue for synthetic actions. Tickets carry no user data. */
export function createProtectionDelivery() {
  let binding: number | undefined;
  const pending = new Set<symbol>();

  return {
    open(requestId: number) {
      pending.clear();
      binding = requestId;
    },
    enqueue(requestId: number) {
      if (binding !== requestId) return undefined;
      const ticket = Symbol("synthetic protection delivery");
      pending.add(ticket);
      return ticket;
    },
    take(requestId: number, ticket: symbol) {
      return binding === requestId && pending.delete(ticket);
    },
    cancel() {
      binding = undefined;
      pending.clear();
    },
    get size() {
      return pending.size;
    },
  };
}
