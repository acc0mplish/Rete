import { createContext, useInsertionEffect, useLayoutEffect, useSyncExternalStore, type ReactNode } from 'react';
import type { createAppLockController } from '../lib/appLockController';
import { isAppLockShortcut } from '../lib/appLockShortcut';
import { canReveal } from '../lib/appLockState';
import { AppLockScreen } from './AppLockScreen';

type AppLockBoundaryProps = {
  controller: ReturnType<typeof createAppLockController>;
  lang: 'ko' | 'en';
  children: ReactNode;
};

export const AppLockContext = createContext<AppLockBoundaryProps['controller'] | null>(null);

export function AppLockBoundary({ controller, lang, children }: AppLockBoundaryProps) {
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  const enabled = state.phase !== 'off';
  const deadline = state.phase === 'open' ? state.deadline : null;

  // Register before child dialogs install their window capture listeners.
  useInsertionEffect(() => {
    if (!enabled) return;

    let held = false;
    const consume = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.isTrusted || event.code !== 'KeyL') return;
      if (!event.repeat) held = false;

      const current = controller.getSnapshot();
      const shouldHide = (current.phase === 'open' || current.challenge !== null) &&
        isAppLockShortcut(event);
      if (!held && !shouldHide) return;

      held = true;
      consume(event);
      if (shouldHide) controller.hide();
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (!held || !event.isTrusted || event.code !== 'KeyL') return;
      held = false;
      consume(event);
    };

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
    };
  }, [controller, enabled]);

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
  if (!hiddenWhileOpen && canReveal(state) && controller.canRender()) {
    return (
      <AppLockContext.Provider value={state.phase === 'open' ? controller : null}>
        {children}
      </AppLockContext.Provider>
    );
  }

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
