// Headless frontend entry for the agent profile (M0-17/M1).
//
// The agent binary runs without a window or controller UI, so the bundle only
// links the profile-selected lazy route boundaries. This keeps frontend
// modules outside the agent seed out of the emitted chunks. It reads the
// generated route table directly instead of the controller runtime so the
// agent bundle does not compile `runtime.ts` from the UI-shell container; the
// map keeps the lazy `load` thunks referenced for the bundler.
import { ACTIVE_MODULE_ROUTES } from "virtual:airhand-module-routes";

export const routes = ACTIVE_MODULE_ROUTES.map((route) => ({ ...route }));
