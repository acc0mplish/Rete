// Lazy route entry for `media.camera`.
import type { ModuleSurfaceProps } from "../entry-types.ts";

export const moduleId = "media.camera" as const;
export { CameraCapture } from "../../lib/camera.ts";
export type { CameraError } from "../../lib/camera.ts";
export { WebcamEncoder, ScreenOutput, screenSize } from "../../lib/usb-video.ts";

export default function MediaCameraSurface(_props: ModuleSurfaceProps) {
  return <div className="module-surface" data-module-id={moduleId} data-camera-surface="true" />;
}
