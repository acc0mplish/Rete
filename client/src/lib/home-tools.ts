import type { ModuleId } from "../generated/moduleRegistry.ts";

export type HomeTool = "search" | "grid" | "general" | "server" | "host" | "updates";

export type HomeToolContext = {
  platform: "web" | "desktop";
  // Caller checks platform registration, default enablement, profile, and build exclusions.
  enabled: (id: ModuleId) => boolean;
  hasDevices: boolean;
  grid: boolean;
  host: boolean;
  updates: boolean;
  blocked: boolean;
};

export function homeTools(ctx: HomeToolContext): HomeTool[] {
  const desktop = ctx.platform === "desktop";
  if (!ctx.enabled(desktop ? "core.ui-shell" : "console.web")) return [];

  const tools: HomeTool[] = [];
  if (ctx.hasDevices && ctx.enabled("core.controller")) tools.push("search");
  if (ctx.grid && ctx.enabled("ops.wall")) tools.push("grid");
  tools.push("general", "server");
  if (desktop && ctx.host && ctx.enabled("core.host")) tools.push("host");
  if (desktop && ctx.updates && ctx.enabled("system.update")) tools.push("updates");
  return tools;
}

export function canUseHomeTool(ctx: HomeToolContext, tool: HomeTool): boolean {
  return !ctx.blocked && homeTools(ctx).includes(tool);
}
