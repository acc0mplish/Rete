export const loadGuestView = import.meta.env.VITE_RETE_GUEST_VIEW === "1"
  ? () => import("../components/GuestView")
  : null;
