// Lazy route entry for `app.remote`.
import type { ModuleSurfaceProps } from "../entry-types.ts";

export const moduleId = "app.remote" as const;
export { ApplicationPicker, ApplicationStatus, DetachedApplication } from "../../components/ApplicationPanel";
export { ApplicationWindow } from "../../lib/application-window.ts";

export default function AppRemoteSurface(_props: ModuleSurfaceProps) {
  return <div className="module-surface" data-module-id={moduleId} data-app-remote="true" />;
}
