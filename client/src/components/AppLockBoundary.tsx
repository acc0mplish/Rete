import { useLayoutEffect, useSyncExternalStore, type ReactNode } from 'react';
import type { createAppLockController } from '../lib/appLockController';
import { canReveal } from '../lib/appLockState';
import { AppLockScreen } from './AppLockScreen';

type AppLockBoundaryProps = {
  controller: ReturnType<typeof createAppLockController>;
  lang: 'ko' | 'en';
  children: ReactNode;
};

export function AppLockBoundary({ controller, lang, children }: AppLockBoundaryProps) {
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  const enabled = state.phase !== 'off';
  const deadline = state.phase === 'open' ? state.deadline : null;

  useLayoutEffect(() => {
    if (!enabled) return;

    const hide = () => controller.hide();
    const handleVisibilityChange = () => {
      if (document.hidden) hide();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', hide);
    handleVisibilityChange();

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', hide);
      hide();
    };
  }, [controller, enabled]);

  useLayoutEffect(() => {
    if (deadline === null) return;

    let timer: number | undefined;
    const scheduleTick = () => {
      const current = controller.getSnapshot();
      if (current.phase !== 'open') return;

      const remaining = current.deadline - Math.floor(performance.now());
      timer = window.setTimeout(() => {
        if (controller.getSnapshot().phase !== 'open') return;
        controller.tick();
        scheduleTick();
      }, Math.min(2_147_483_647, Math.max(1, remaining)));
    };
    const guardedEvents = ['keydown', 'keyup', 'pointerdown', 'pointerup', 'click'];
    const guardInput = (event: Event) => {
      if (controller.getSnapshot().phase === 'open') {
        controller.tick();
        if (controller.getSnapshot().phase === 'open' && event.isTrusted &&
            (event.type === 'keydown' || event.type === 'pointerdown')) {
          controller.activity();
        }
      }

      // The controller can lock before React removes the open screen's listeners.
      if (controller.getSnapshot().phase === 'open') return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };

    if (document.hidden) {
      controller.hide();
      return;
    }

    controller.tick();
    if (controller.getSnapshot().phase !== 'open') return;
    scheduleTick();
    for (const type of guardedEvents) window.addEventListener(type, guardInput, true);

    return () => {
      window.clearTimeout(timer);
      for (const type of guardedEvents) window.removeEventListener(type, guardInput, true);
    };
  }, [controller, deadline]);

  const hiddenWhileOpen = state.phase === 'open' && typeof document !== 'undefined' && document.hidden;
  if (!hiddenWhileOpen && canReveal(state) && controller.canRender()) return <>{children}</>;

  return (
    <AppLockScreen
      lang={lang}
      blocked={state.phase === 'blocked'}
      pending={state.challenge !== null}
      onUnlock={() => void controller.unlock()}
      onRecover={() => void controller.recover()}
    />
  );
}
