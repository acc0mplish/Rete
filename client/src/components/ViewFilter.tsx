import { useEffect, useId, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { BUILD_PROFILE, EXCLUDED_MODULE_IDS } from "virtual:rete-module-routes";
import { api } from "../lib/api";
import { useLang } from "../lib/i18n";
import type { RemoteSession } from "../lib/session";
import { isDesktop, useStore } from "../lib/store";
import { setViewOptions, subscribeViewOptions, viewBlock, viewOptions, type ViewOptions } from "../lib/view-filter";
import { attachLens } from "../lib/view-lens";
import { moduleUiRegistration } from "../modules/ui-registry";
import "./viewFilter.css";

export function viewFilterAvailable(platform: typeof api.kind): boolean {
  if (import.meta.env.VITE_RETE_VIEW_FILTER !== "1") return false;
  if (BUILD_PROFILE !== "full" && BUILD_PROFILE !== "controller") return false;
  const owners = platform === "web" ? ["console.web"] as const : ["core.ui-shell", "core.controller"] as const;
  return owners.every((id) =>
    !EXCLUDED_MODULE_IDS.includes(id) && moduleUiRegistration(id)?.manifest.defaultEnabled === true,
  );
}

const filterAttribute = "data-rete-view-filter";
const filterValues = ["off", "contrast", "red-green", "blue-yellow"] as const;
const lensValues = [0, 2, 3] as const;

const copy = {
  en: {
    title: "Viewing aids · This device only",
    filter: "Screen filter",
    lens: "Pointer magnifier",
    filters: ["Off", "High contrast", "Red–green aid", "Blue–yellow aid"],
    off: "Off",
    color: "Viewing aids are paused while AV1 High (True Color) is selected or in use.",
    native: "Viewing aids are unavailable with native video.",
    inactive: "Viewing aids require a visible, live desktop session.",
    unsupported: "Viewing aids are unsupported in this window.",
    conflict: "Viewing aids are paused while another screen filter is applied.",
  },
  ko: {
    title: "화면 보기 보조 · 이 기기에만 적용",
    filter: "화면 필터",
    lens: "포인터 확대",
    filters: ["끔", "고대비", "적록 구분 보조", "청황 구분 보조"],
    off: "끔",
    color: "AV1 High(트루컬러)가 선택되어 있거나 사용 중이면 보기 보조가 일시 중지됩니다.",
    native: "네이티브 영상에서는 보기 보조를 사용할 수 없습니다.",
    inactive: "화면에 표시 중인 데스크톱 연결에서만 보기 보조를 사용할 수 있습니다.",
    unsupported: "이 창에서는 보기 보조를 지원하지 않습니다.",
    conflict: "다른 화면 필터가 적용되어 보기 보조가 일시 중지됩니다.",
  },
};

function directCanvases(s: RemoteSession): HTMLCanvasElement[] {
  return Array.from(s.screen.querySelectorAll<HTMLCanvasElement>(":scope > canvas.remote-canvas"))
    .filter((canvas) => {
      if (!canvas.isConnected) return false;
      const { width, height } = canvas.getBoundingClientRect();
      if (width <= 0 || height <= 0) return false;
      if (canvas.checkVisibility) return canvas.checkVisibility({ opacityProperty: true, visibilityProperty: true });
      if (getComputedStyle(canvas).visibility !== "visible") return false;
      for (let node: Element | null = canvas; node; node = node.parentElement) {
        if (getComputedStyle(node).opacity === "0") return false;
      }
      return true;
    });
}

const rejectedFilter = new WeakSet<RemoteSession>();

function hasFilterConflict(canvases: HTMLCanvasElement[]): boolean {
  return canvases.some((canvas) => {
    if (canvas.style.filter && canvas.style.filter !== "none") return true;
    const own = canvas.getAttribute(filterAttribute);
    const actual = getComputedStyle(canvas).filter;
    if (!own) return actual !== "none";
    if (own === "contrast") {
      const match = /^contrast\(\s*([\d.]+)(%?)\s*\)$/.exec(actual);
      return !match || Number(match[1]) !== (match[2] ? 150 : 1.5);
    }
    const url = /^url\(\s*(["']?)([^"']+)\1\s*\)$/.exec(actual)?.[2].trim();
    const fragment = `#rete-view-${own}`;
    return url !== fragment && url !== canvas.ownerDocument.URL.split("#")[0] + fragment;
  });
}

type Block = ReturnType<typeof viewBlock> | "unsupported" | "conflict";

function blocked(s: RemoteSession, hidden: boolean): Block {
  if (hidden || document.hidden) return "inactive";
  const reason = viewBlock(s);
  if (reason) return reason;
  if (!globalThis.CSS?.supports("filter", "contrast(1.5)")
    || !CSS.supports("filter", 'url("#rete-view-red-green")')
    || typeof MutationObserver !== "function"
    || typeof requestAnimationFrame !== "function") return "unsupported";
  return null;
}

function useOptions(s: RemoteSession) {
  return useSyncExternalStore(
    (listener) => subscribeViewOptions(s, listener),
    () => viewOptions(s),
  );
}

export default function ViewFilterControls({ s }: { s: RemoteSession }) {
  return viewFilterAvailable(api.kind) ? <Controls s={s} /> : null;
}

function Controls({ s }: { s: RemoteSession }) {
  const messages = copy[useLang()];
  const options = useOptions(s);
  const id = useId();
  const hidden = useStore((state) => state.consoleHidden || state.view !== s.id);
  const [reason, setReason] = useState<Block>("inactive");
  const status = reason ?? (options.filter === "off" && !options.lens && rejectedFilter.has(s) ? "conflict" : null);

  useEffect(() => {
    let frame = 0;
    function refresh() {
      const block = blocked(s, hidden);
      const canvases = block ? [] : directCanvases(s);
      setReason(block ?? (!canvases.length ? "inactive" : hasFilterConflict(canvases) ? "conflict" : null));
    }
    function tick() {
      refresh();
      frame = requestAnimationFrame(tick);
    }
    refresh();
    if (typeof requestAnimationFrame === "function") frame = requestAnimationFrame(tick);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [s, hidden]);

  const update = (next: ViewOptions) => {
    if (!blocked(s, hidden)) {
      const canvases = directCanvases(s);
      if (canvases.length && !hasFilterConflict(canvases)) setViewOptions(s, next);
    }
  };

  return (
    <fieldset className="view-filter-controls" disabled={reason !== null} aria-describedby={status ? id : undefined}>
      <legend>{messages.title}</legend>
      <label>
        {messages.filter}
        <select value={options.filter} onChange={(event) => {
          const filter = filterValues.find((value) => value === event.currentTarget.value);
          if (filter !== undefined) update({ ...viewOptions(s), filter });
        }}>
          {filterValues.map((filter, index) => <option key={filter} value={filter}>{messages.filters[index]}</option>)}
        </select>
      </label>
      <label>
        {messages.lens}
        <select value={options.lens} onChange={(event) => {
          const lens = lensValues.find((value) => String(value) === event.currentTarget.value);
          if (lens !== undefined) update({ ...viewOptions(s), lens });
        }}>
          {lensValues.map((lens) => <option key={lens} value={lens}>{lens ? `${lens}×` : messages.off}</option>)}
        </select>
      </label>
      {status && <p id={id} role="status">{messages[status]}</p>}
    </fieldset>
  );
}

export function ActiveViewFilter() {
  return viewFilterAvailable(api.kind) ? <ActiveSession /> : null;
}

function ActiveSession() {
  const s = useStore((state) => {
    if (state.consoleHidden) return undefined;
    const active = state.sessions.find((session) => session.id === state.view);
    return active && isDesktop(active) ? active : undefined;
  });
  return s ? <SessionEffects s={s} /> : null;
}

function SessionEffects({ s }: { s: RemoteSession }) {
  const options = useOptions(s);
  const enabled = options.filter !== "off" || options.lens !== 0;

  useLayoutEffect(() => {
    if (!enabled || typeof MutationObserver !== "function" || typeof requestAnimationFrame !== "function") return;
    return attachViewEffects(s);
  }, [enabled, options, s]);

  if (!enabled || options.filter === "off" || options.filter === "contrast") return null;
  return (
    <svg className="view-filter-definitions" width="0" height="0" aria-hidden="true" focusable="false">
      <defs>
        <filter id="rete-view-red-green" colorInterpolationFilters="sRGB">
          <feColorMatrix values=".75 .25 0 0 0  .15 .85 0 0 0  .35 -.35 1 0 0  0 0 0 1 0" />
        </filter>
        <filter id="rete-view-blue-yellow" colorInterpolationFilters="sRGB">
          <feColorMatrix values="1 .3 -.3 0 0  0 .8 .2 0 0  0 .2 .8 0 0  0 0 0 1 0" />
        </filter>
      </defs>
    </svg>
  );
}

function attachViewEffects(s: RemoteSession): () => void {
  const filtered = new Set<HTMLCanvasElement>();
  let stopLens: (() => void) | undefined;
  let lensZoom: ViewOptions["lens"] = 0;
  let frame = 0;
  let failed = false;
  let pageHidden = false;

  function setLens(zoom: ViewOptions["lens"]) {
    if (zoom === lensZoom) return;
    const stop = stopLens;
    lensZoom = 0;
    stopLens = undefined;
    stop?.();
    if (zoom) {
      stopLens = attachLens(s, zoom);
      lensZoom = zoom;
    }
  }

  function clear() {
    for (const canvas of filtered) canvas.removeAttribute(filterAttribute);
    filtered.clear();
    setLens(0);
  }

  function pauseForConflict(canvases: HTMLCanvasElement[]) {
    clear();
    // Rules targeting our attribute disappear on cleanup. Require a manual
    // retry in that case so the next frame cannot reapply the losing filter.
    if (!hasFilterConflict(canvases)) {
      rejectedFilter.add(s);
      setViewOptions(s, { filter: "off", lens: 0 });
    }
  }

  function sync() {
    if (failed) return;
    try {
      const options = viewOptions(s);
      if (blocked(s, pageHidden) || (options.filter === "off" && !options.lens)) return clear();
      const canvases = directCanvases(s);
      if (!canvases.length) return clear();
      if (hasFilterConflict(canvases)) return pauseForConflict(canvases);
      rejectedFilter.delete(s);

      for (const canvas of filtered) {
        if (options.filter === "off" || !canvases.includes(canvas)) {
          canvas.removeAttribute(filterAttribute);
          filtered.delete(canvas);
        }
      }
      if (options.filter !== "off") {
        for (const canvas of canvases) {
          const changed = canvas.getAttribute(filterAttribute) !== options.filter;
          if (changed) canvas.setAttribute(filterAttribute, options.filter);
          filtered.add(canvas);
          if (changed && hasFilterConflict([canvas])) return pauseForConflict(canvases);
        }
      }
      setLens(options.lens);
    } catch {
      failed = true;
      clear();
    }
  }

  const observer = new MutationObserver((records) => {
    if (records.some(({ target, type }) => target === s.screen
      || (type === "attributes" && target instanceof Element
        && target.parentElement === s.screen && target.localName === "canvas"
        && !target.hasAttribute("data-view-lens")))) sync();
  });
  const unsubscribe = s.subscribe(sync);
  const unsubscribeOptions = subscribeViewOptions(s, sync);
  observer.observe(s.screen, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["class", "hidden", "style"],
  });
  function hidePage() {
    pageHidden = true;
    clear();
  }
  function showPage() {
    pageHidden = false;
    sync();
  }
  document.addEventListener("visibilitychange", sync);
  window.addEventListener("pagehide", hidePage);
  window.addEventListener("pageshow", showPage);

  function tick() {
    sync();
    if (!failed) frame = requestAnimationFrame(tick);
  }
  tick();

  return () => {
    cancelAnimationFrame(frame);
    observer.disconnect();
    unsubscribe();
    unsubscribeOptions();
    document.removeEventListener("visibilitychange", sync);
    window.removeEventListener("pagehide", hidePage);
    window.removeEventListener("pageshow", showPage);
    clear();
  };
}
