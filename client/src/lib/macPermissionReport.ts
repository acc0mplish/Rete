import { macPermissionDelta, type MacPermissionResult } from "./macPermissionDelta.ts";

export type MacPermissionSample = {
  permissions: MacPermissionResult;
  checkedAt: Date;
};

export function projectMacPermissionRecheck(previous: MacPermissionSample | null, current: MacPermissionSample) {
  const checkedAt = current.checkedAt.getTime();
  return {
    ...current,
    delta: previous && checkedAt > previous.checkedAt.getTime()
      ? macPermissionDelta(previous.permissions, current.permissions)
      : null,
  };
}
