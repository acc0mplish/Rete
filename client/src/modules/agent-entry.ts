// Headless frontend entry for the agent profile (M0-17/M1).
//
// The agent binary runs without a window or controller UI, so the bundle only
// links the profile-selected lazy route boundaries. This keeps frontend
// modules outside the agent seed out of the emitted chunks.
import { activeModuleRoutes } from "./runtime.ts";

export const routes = activeModuleRoutes();
