import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { IconClose, IconGrid, IconSearch, IconSettings, IconSliders, IconWarn } from "../../Icons.tsx";
import { isImeKey } from "../../../lib/ime-key.ts";
import { REPORT_STATE_LABELS, registeredTotal } from "../contracts.ts";
import type { ClientFilters, ClientPage, ManagementSession, ReportState } from "../contracts.ts";
import { useImeForm } from "../useImeForm.ts";
import "./fleetTools.css";

export type FleetToolsProps = {
  readonly session: ManagementSession;
  readonly ko: boolean;
  readonly page: ClientPage | null;
  readonly filters: ClientFilters;
  readonly onFilters: (filters: ClientFilters) => void;
  readonly view: "list" | "grid";
  readonly onView: (view: "list" | "grid") => void;
  readonly hiddenColumns: string[];
  readonly onColumns: (columns: string[]) => void;
  readonly searchRequest: number;
  readonly attentionSupport?: "unknown" | "supported" | "unsupported";
};

type Popover = "filters" | "columns";

const STATUS_TABS = ["delayed", "long-unreported", "never-reported", "pending"] as const satisfies readonly ReportState[];
const EXTRA_STATUSES = ["never-reported", "pending"] as const satisfies readonly ReportState[];
type FleetTab = {
  readonly key: "all" | "attention" | "below" | ReportState;
  readonly status: ReportState | null;
  readonly kind: "all" | "attention" | "below" | "status";
  readonly label: string;
  readonly title: string | null;
};
const COLUMN_KEYS = ["group", "time", "status", "version", "os", "name"] as const;
type ColumnKey = (typeof COLUMN_KEYS)[number];
const isAlwaysExtraTab = (tab: FleetTab): boolean =>
  tab.kind === "status" && tab.status !== null && (EXTRA_STATUSES as readonly ReportState[]).includes(tab.status);

const STATUS_LABELS_EN: Readonly<Record<ReportState, string>> = {
  normal: "Normal",
  delayed: "Delayed",
  "long-unreported": "Long unreported",
  "never-reported": "Never reported",
  pending: "Pending",
};

function statusLabel(status: ReportState, ko: boolean): string {
  if (ko) return REPORT_STATE_LABELS[status] || "상태 알 수 없음";
  return STATUS_LABELS_EN[status] || "Unknown";
}

function osOptionLabel(id: string, label: string, ko: boolean): string {
  const idValue = id.trim().toLowerCase();
  const labelValue = label.trim().toLowerCase();
  const key = idValue || labelValue;
  if (key === "macos" || key === "mac" || key === "osx" || key === "darwin" || labelValue === "macos" || labelValue === "mac os") {
    return "macOS";
  }
  if (key === "windows" || key === "win" || key === "win32" || labelValue === "windows" || key.startsWith("win")) {
    return "Windows";
  }
  if (key === "linux" || labelValue === "linux" || key.includes("linux")) return "Linux";
  if (key === "unknown" || key === "unidentified" || key === "" || labelValue === "unknown" || labelValue === "unidentified") {
    return ko ? "알 수 없음" : "Unknown";
  }
  const trimmed = label.trim();
  if (trimmed !== "" && trimmed.toLowerCase() !== idValue) return trimmed;
  return ko ? "알 수 없음" : "Unknown";
}

const COLUMN_LABELS: Readonly<Record<ColumnKey, { readonly ko: string; readonly en: string }>> = {
  group: { ko: "그룹", en: "Group" },
  time: { ko: "마지막 보고", en: "Last report" },
  status: { ko: "보고 상태", en: "Status" },
  version: { ko: "버전", en: "Version" },
  os: { ko: "OS 아이콘", en: "OS icon" },
  name: { ko: "기기 이름", en: "Device name" },
};

const NUMBER_FORMATS = {
  ko: new Intl.NumberFormat("ko-KR"),
  en: new Intl.NumberFormat("en-US"),
} as const;

const TIME_FORMATS = {
  ko: new Intl.DateTimeFormat("ko-KR", {
    timeZone: "Asia/Seoul", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }),
  en: new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Seoul", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }),
} as const;

function formatTimestamp(value: string, formatter: Intl.DateTimeFormat): string {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? formatter.format(new Date(parsed)) : "—";
}

function ListIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01" />
    </svg>
  );
}

function MoreIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <circle cx="5" cy="12" r="1.6" />
      <circle cx="12" cy="12" r="1.6" />
      <circle cx="19" cy="12" r="1.6" />
    </svg>
  );
}

export function FleetTools({
  session, ko, page, filters, onFilters, view, onView, hiddenColumns, onColumns, searchRequest,
  attentionSupport: requestedAttentionSupport,
}: FleetToolsProps) {
  const [searchOpen, setSearchOpen] = useState(false);
  const [draft, setDraft] = useState(filters.q);
  const [openPopover, setOpenPopover] = useState<Popover | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [visibleStatusCount, setVisibleStatusCount] = useState<number | null>(null);

  const tabsRootRef = useRef<HTMLDivElement>(null);
  const tabWidthsRef = useRef<Record<string, number>>({});
  const fitSignatureRef = useRef<string | null>(null);
  const recomputeRef = useRef<() => void>(() => {});
  const pendingMoreTriggerFocus = useRef(false);
  const pendingVisibleFocusKey = useRef<string | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const searchButton = useRef<HTMLButtonElement>(null);
  const filterTrigger = useRef<HTMLButtonElement>(null);
  const columnsTrigger = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const tabListRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const moreTriggerRef = useRef<HTMLButtonElement>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const moreItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const pendingMoreFocus = useRef<"first" | "last" | null>(null);
  // A positive request count can arrive on first mount when another route hands off to device search.
  const lastSearchRequest = useRef(0);
  const pendingSearchFocus = useRef<"focus" | "select" | null>(null);
  const returnFocusToSearch = useRef(false);
  const imeForm = useImeForm();

  const searchId = useId();
  const filterPopoverId = useId();
  const columnsPopoverId = useId();
  const moreMenuId = useId();
  const filterTitleId = `${filterPopoverId}-title`;
  const columnsTitleId = `${columnsPopoverId}-title`;

  const t = (korean: string, english: string) => (ko ? korean : english);
  const formatNumber = NUMBER_FORMATS[ko ? "ko" : "en"];
  const formatTime = TIME_FORMATS[ko ? "ko" : "en"];
  const scope = session.scope;
  const total = page ? registeredTotal(page.counts, null) : null;
  const versionCounts = page?.versionCounts ?? null;
  const attentionSupport: "unknown" | "supported" | "unsupported" = requestedAttentionSupport ?? (
    page !== null && (typeof page.attentionTotal === "number" || typeof page.attentionUnknown === "number")
      ? "supported"
      : filters.attention === "only" || filters.attention === "summary" ? "unknown" : "unsupported"
  );
  const attentionSelected = attentionSupport !== "unsupported" && filters.attention === "only";
  const actionSelected = attentionSupport === "unsupported" && filters.versionState === "below";
  const showActionTab = attentionSupport !== "unsupported" || versionCounts !== null || actionSelected;
  const attentionUnknown = page !== null && typeof page.attentionUnknown === "number" ? page.attentionUnknown : null;
  const scopeFilterCount =
    (filters.site !== null ? 1 : 0) + (filters.group !== null ? 1 : 0) + (filters.os !== null ? 1 : 0);
  const hiddenCount = COLUMN_KEYS.filter(key => hiddenColumns.includes(key)).length;
  const groups = scope.groups.filter(group => filters.site === null || group.siteId === filters.site);
  const outages = page !== null && Array.isArray(page.collection) && page.collection.length > 0 ? page.collection : null;
  const tabs: readonly FleetTab[] = [
    { key: "all", status: null, kind: "all", label: t("전체", "All"), title: null },
    ...(showActionTab ? [attentionSupport !== "unsupported" ? {
      key: "attention" as const,
      status: null,
      kind: "attention" as const,
      label: t("조치 필요", "Action needed"),
      title: attentionUnknown !== null && attentionUnknown > 0
        ? t(`조치가 필요한 장치만 표시 · 미확인 ${formatNumber.format(attentionUnknown)}대`,
          `Show devices needing attention only · ${formatNumber.format(attentionUnknown)} unknown`)
        : t("버전 미달·업데이트 실패·정책 불일치·권한 필요·디스크 부족 장치만 표시",
          "Show only devices needing attention"),
    } : {
      key: "below" as const,
      status: null,
      kind: "below" as const,
      label: t("조치 필요", "Action needed"),
      title: t("대상 버전 미만 장치만 표시", "Target version below only"),
    }] : []),
    ...STATUS_TABS.map(status => ({
      key: status,
      status,
      kind: "status" as const,
      label: statusLabel(status, ko),
      title: null,
    })),
  ];
  const tabSelected = (tab: FleetTab): boolean =>
    tab.kind === "attention" ? attentionSelected
      : tab.kind === "below" ? actionSelected
        : !attentionSelected && !actionSelected && tab.status === filters.status;
  const baseTabs = tabs.filter(tab => !isAlwaysExtraTab(tab));
  const fixedCandidateKeys = baseTabs.filter(tab => tab.kind !== "status").map(tab => tab.key);
  const statusCandidateKeys = baseTabs.filter(tab => tab.kind === "status").map(tab => tab.key);
  const shownStatusCount = visibleStatusCount === null
    ? statusCandidateKeys.length
    : Math.max(0, Math.min(visibleStatusCount, statusCandidateKeys.length));
  const visibleKeySet = new Set<string>([
    ...fixedCandidateKeys,
    ...statusCandidateKeys.slice(0, shownStatusCount),
  ]);
  const mainTabs = baseTabs.filter(tab => visibleKeySet.has(tab.key));
  const moreTabs = tabs.filter(tab => !visibleKeySet.has(tab.key));
  const selectedTabIndex = tabs.findIndex(tabSelected);
  const selectedTab = selectedTabIndex >= 0 ? tabs[selectedTabIndex] ?? null : null;
  const selectedExtra = selectedTab !== null && moreTabs.some(tab => tab.key === selectedTab.key) ? selectedTab : null;
  const selectedMainIndex = selectedTab !== null ? mainTabs.findIndex(tab => tab.key === selectedTab.key) : -1;
  const focusableMainIndex = selectedMainIndex >= 0 ? selectedMainIndex : 0;
  const tabCount = (tab: FleetTab): number | null => {
    if (tab.kind === "attention") return page?.attentionTotal ?? null;
    if (tab.kind === "below") return versionCounts?.below ?? null;
    if (tab.kind === "all") return total;
    if (page === null || tab.status === null) return null;
    return page.counts[tab.status];
  };

  const fitSignature = `${ko ? "ko" : "en"}|${attentionUnknown ?? "x"}|${
    tabs.map(tab => `${tab.key}:${tab.label}:${tabCount(tab) ?? "-"}`).join("|")
  }`;

  useLayoutEffect(() => {
    if (fitSignatureRef.current !== fitSignature) {
      fitSignatureRef.current = fitSignature;
      tabWidthsRef.current = {};
      if (visibleStatusCount !== null) {
        setVisibleStatusCount(null);
        return;
      }
    }
    const widths = tabWidthsRef.current;
    const list = tabListRef.current;
    if (list) {
      list.querySelectorAll<HTMLButtonElement>("button[data-status]").forEach(button => {
        const key = button.getAttribute("data-status");
        if (!key) return;
        const width = button.getBoundingClientRect().width;
        if (width > 0) widths[key] = width;
      });
    }
    const recompute = () => {
      const root = tabsRootRef.current;
      if (!root) return;
      const containerWidth = root.getBoundingClientRect().width;
      if (containerWidth <= 0) return;
      const moreWidth = moreTriggerRef.current?.getBoundingClientRect().width ?? 0;
      if (moreWidth <= 0) return;
      const gap = 3;
      const margin = 4;
      const fixedWidths = fixedCandidateKeys.map(key => widths[key] ?? 0);
      const statusWidths = statusCandidateKeys.map(key => widths[key] ?? 0);
      if (fixedWidths.some(width => width <= 0) || statusWidths.some(width => width <= 0)) return;
      const fits = (count: number) => {
        const visibleWidths = [...fixedWidths, ...statusWidths.slice(0, count)].map(width => width + margin);
        const listWidth = visibleWidths.reduce((sum, width) => sum + width, 0) + gap * Math.max(0, visibleWidths.length - 1);
        return listWidth + gap + moreWidth <= containerWidth + 0.5;
      };
      let fit = 0;
      for (let index = 0; index < statusWidths.length; index += 1) {
        if (!fits(index + 1)) break;
        fit = index + 1;
      }
      const nextVisibleKeys = new Set<string>([
        ...fixedCandidateKeys,
        ...statusCandidateKeys.slice(0, fit),
      ]);
      const active = document.activeElement;
      if (active instanceof HTMLElement) {
        const activeKey = active.getAttribute("data-status");
        if (activeKey) {
          if (tabListRef.current?.contains(active) && !nextVisibleKeys.has(activeKey)) {
            pendingMoreTriggerFocus.current = true;
          } else if (moreMenuRef.current?.contains(active) && nextVisibleKeys.has(activeKey)) {
            pendingVisibleFocusKey.current = activeKey;
            setMoreOpen(false);
          }
        }
      }
      if (shownStatusCount !== fit) setVisibleStatusCount(fit);
    };
    recomputeRef.current = recompute;
    recompute();
  });

  useEffect(() => {
    const root = tabsRootRef.current;
    if (!root) return;
    const handle = () => recomputeRef.current();
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(handle);
      observer.observe(root);
      window.addEventListener("resize", handle);
      return () => {
        observer.disconnect();
        window.removeEventListener("resize", handle);
      };
    }
    window.addEventListener("resize", handle);
    return () => window.removeEventListener("resize", handle);
  }, []);

  useLayoutEffect(() => {
    if (pendingMoreTriggerFocus.current) {
      pendingMoreTriggerFocus.current = false;
      if (moreTabs.length > 0) moreTriggerRef.current?.focus({ preventScroll: true });
    }
    const key = pendingVisibleFocusKey.current;
    if (key !== null) {
      const index = mainTabs.findIndex(tab => tab.key === key);
      if (index >= 0) {
        pendingVisibleFocusKey.current = null;
        tabRefs.current[index]?.focus({ preventScroll: true });
      }
    }
  });

  useEffect(() => {
    setDraft(filters.q);
  }, [filters.q]);

  useEffect(() => {
    if (searchRequest <= 0) {
      if (lastSearchRequest.current !== 0) lastSearchRequest.current = 0;
      return;
    }
    if (searchRequest === lastSearchRequest.current) return;
    lastSearchRequest.current = searchRequest;
    const attention = attentionSupport === "unsupported" ? null : "summary";
    if ((filters.attention ?? null) !== attention || filters.status !== null || (filters.versionState ?? null) !== null) {
      onFilters({ ...filters, attention, status: null, versionState: null });
    }
    setOpenPopover(null);
    setMoreOpen(false);
    setSearchOpen(true);
    const input = searchInput.current;
    if (input) {
      pendingSearchFocus.current = null;
      input.focus({ preventScroll: true });
      input.select();
    } else {
      pendingSearchFocus.current = "select";
    }
  }, [searchRequest]);

  useEffect(() => {
    if (!searchOpen || pendingSearchFocus.current === null) return;
    const mode = pendingSearchFocus.current;
    pendingSearchFocus.current = null;
    const input = searchInput.current;
    if (!input) return;
    input.focus({ preventScroll: true });
    if (mode === "select") input.select();
  }, [searchOpen]);

  useEffect(() => {
    if (searchOpen || !returnFocusToSearch.current) return;
    returnFocusToSearch.current = false;
    searchButton.current?.focus({ preventScroll: true });
  }, [searchOpen]);

  useEffect(() => {
    const active = openPopover;
    if (active === null) return;
    popoverRef.current?.focus({ preventScroll: true });

    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      setOpenPopover(null);
      const trigger = active === "filters" ? filterTrigger.current : columnsTrigger.current;
      trigger?.focus({ preventScroll: true });
    };
    const closeOutside = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      const popover = popoverRef.current;
      const trigger = active === "filters" ? filterTrigger.current : columnsTrigger.current;
      if (popover?.contains(target) || trigger?.contains(target)) return;
      setOpenPopover(null);
    };

    document.addEventListener("keydown", closeOnEscape, true);
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("mousedown", closeOutside);
    return () => {
      document.removeEventListener("keydown", closeOnEscape, true);
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("mousedown", closeOutside);
    };
  }, [openPopover]);

  function openSearch(select: boolean) {
    setOpenPopover(null);
    setMoreOpen(false);
    const input = searchInput.current;
    if (input) {
      input.focus({ preventScroll: true });
      if (select) input.select();
      return;
    }
    pendingSearchFocus.current = select ? "select" : "focus";
    setSearchOpen(true);
  }

  function closeSearch(restoreFocus: boolean) {
    setDraft(filters.q);
    returnFocusToSearch.current = restoreFocus;
    setSearchOpen(false);
  }

  function applySearchDraft() {
    if (draft === filters.q) return;
    onFilters({ ...filters, q: draft });
  }

  function submitSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    applySearchDraft();
  }

  function closePopover(restoreFocus: boolean) {
    const active = openPopover;
    setOpenPopover(null);
    if (!restoreFocus || active === null) return;
    const trigger = active === "filters" ? filterTrigger.current : columnsTrigger.current;
    trigger?.focus({ preventScroll: true });
  }

  function selectTab(tab: FleetTab) {
    setMoreOpen(false);
    if (tab.kind === "attention") {
      if (attentionSelected && filters.status === null && filters.versionState == null) return;
      onFilters({ ...filters, attention: "only", versionState: null, status: null });
      return;
    }
    if (tab.kind === "below") {
      if (actionSelected && filters.status === null) return;
      onFilters({
        ...filters,
        ...(filters.attention === undefined ? {} : { attention: null }),
        versionState: "below", status: null,
      });
      return;
    }
    if (!attentionSelected && !actionSelected && filters.status === tab.status && filters.versionState == null &&
        (attentionSupport === "unsupported" || filters.attention === "summary" || filters.attention == null)) return;
    const attention = attentionSupport === "unsupported" ? null : "summary";
    onFilters({
      ...filters,
      ...(attention === null && filters.attention === undefined ? {} : { attention }),
      versionState: null,
      status: tab.status,
    });
  }

  function revealTab(tab: HTMLButtonElement | null) {
    const list = tabListRef.current;
    if (!list || !tab) return;
    const listRect = list.getBoundingClientRect();
    const tabRect = tab.getBoundingClientRect();
    if (listRect.width <= 0 || tabRect.width <= 0) {
      if (typeof tab.scrollIntoView === "function") {
        tab.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
      return;
    }
    const margin = 8;
    if (tabRect.left < listRect.left) list.scrollLeft += tabRect.left - listRect.left - margin;
    else if (tabRect.right > listRect.right) list.scrollLeft += tabRect.right - listRect.right + margin;
  }

  useEffect(() => {
    const index = selectedMainIndex >= 0 ? selectedMainIndex : focusableMainIndex;
    revealTab(tabRefs.current[index] ?? null);
  }, [selectedMainIndex, focusableMainIndex, mainTabs.length]);

  useEffect(() => {
    if (!moreOpen) return;
    const mode = pendingMoreFocus.current;
    pendingMoreFocus.current = null;
    const index = mode === "last" ? moreTabs.length - 1 : 0;
    (moreItemRefs.current[index] ?? moreMenuRef.current)?.focus({ preventScroll: true });
  }, [moreOpen]);

  useEffect(() => {
    if (!moreOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      setMoreOpen(false);
      moreTriggerRef.current?.focus({ preventScroll: true });
    };
    const closeOutside = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (moreMenuRef.current?.contains(target) || moreTriggerRef.current?.contains(target)) return;
      setMoreOpen(false);
    };
    document.addEventListener("keydown", closeOnEscape, true);
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("mousedown", closeOutside);
    return () => {
      document.removeEventListener("keydown", closeOnEscape, true);
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("mousedown", closeOutside);
    };
  }, [moreOpen]);

  function focusMainTab(index: number) {
    const target = tabRefs.current[index] ?? null;
    target?.focus({ preventScroll: true });
    revealTab(target);
  }

  function handleTabKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>, index: number) {
    let next = -1;
    if (event.key === "ArrowRight") {
      if (index === mainTabs.length - 1) {
        if (moreTabs.length > 0) {
          event.preventDefault();
          moreTriggerRef.current?.focus({ preventScroll: true });
        }
        return;
      }
      next = index + 1;
    } else if (event.key === "ArrowLeft") next = (index - 1 + mainTabs.length) % mainTabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = mainTabs.length - 1;
    if (next < 0 || next >= mainTabs.length) return;
    event.preventDefault();
    const target = mainTabs[next];
    if (!target) return;
    selectTab(target);
    focusMainTab(next);
  }

  function toggleMore() {
    setOpenPopover(null);
    pendingMoreFocus.current = null;
    setMoreOpen(!moreOpen);
  }

  function handleMoreKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>) {
    if (event.key === "Tab") {
      if (moreOpen) setMoreOpen(false);
      return;
    }
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      focusMainTab(mainTabs.length - 1);
      return;
    }
    if (event.key === "ArrowRight" || event.key === "Home") {
      event.preventDefault();
      focusMainTab(0);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      focusMainTab(mainTabs.length - 1);
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const mode: "first" | "last" = event.key === "ArrowDown" ? "first" : "last";
      if (moreOpen) {
        const index = mode === "last" ? moreTabs.length - 1 : 0;
        (moreItemRefs.current[index] ?? moreMenuRef.current)?.focus({ preventScroll: true });
      } else {
        pendingMoreFocus.current = mode;
        setOpenPopover(null);
        setMoreOpen(true);
      }
    }
  }

  function chooseExtraTab(tab: FleetTab) {
    selectTab(tab);
    moreTriggerRef.current?.focus({ preventScroll: true });
  }

  function handleMoreItemKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>, index: number) {
    let next = -1;
    if (event.key === "ArrowDown") next = (index + 1) % moreTabs.length;
    else if (event.key === "ArrowUp") next = (index - 1 + moreTabs.length) % moreTabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = moreTabs.length - 1;
    else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setMoreOpen(false);
      moreTriggerRef.current?.focus({ preventScroll: true });
      return;
    } else if (event.key === "Tab") {
      setMoreOpen(false);
      return;
    }
    if (next < 0 || next >= moreTabs.length) return;
    event.preventDefault();
    (moreItemRefs.current[next] ?? moreMenuRef.current)?.focus({ preventScroll: true });
  }

  function selectSite(value: string) {
    const nextSite = scope.sites.find(site => site.id === value)?.id ?? null;
    const group = scope.groups.find(option => option.id === filters.group);
    const keepGroup = group !== undefined && (nextSite === null || group.siteId === nextSite);
    const nextGroup = keepGroup ? filters.group : null;
    if (nextSite === filters.site && nextGroup === filters.group) return;
    onFilters({ ...filters, site: nextSite, group: nextGroup });
  }

  function selectGroup(value: string) {
    const nextGroup = groups.some(group => group.id === value) ? value : null;
    if (nextGroup === filters.group) return;
    onFilters({ ...filters, group: nextGroup });
  }

  function selectOs(value: string) {
    const nextOs = scope.os.find(option => option.id === value)?.id ?? null;
    if (nextOs === filters.os) return;
    onFilters({ ...filters, os: nextOs });
  }

  function resetScopeFilters() {
    if (filters.site === null && filters.group === null && filters.os === null) return;
    onFilters({ ...filters, site: null, group: null, os: null });
  }

  function toggleColumn(key: ColumnKey) {
    const next = hiddenColumns.includes(key)
      ? hiddenColumns.filter(column => column !== key)
      : [...hiddenColumns.filter(column => column !== key), key];
    onColumns(next);
  }

  return (
    <section className="rc-fleet-tools" aria-label={t("장치 도구", "Device tools")}
      data-testid="fleet-tools" lang={ko ? "ko" : "en"}>
      <div className="rc-fleet-tools__row">
        <div className="rc-fleet-tools__heading">
          <h1>{t("장치", "Devices")}</h1>
          {total === null ? (
            <span className="rc-fleet-tools__total rc-fleet-tools__total--unknown" data-testid="fleet-total"
              aria-label={t("전체 장치 수 집계 불러오는 중", "Loading total device count")}>—</span>
          ) : (
            <span className="rc-fleet-tools__total" data-testid="fleet-total">
              <strong>{formatNumber.format(total)}</strong>
              <span>{ko ? "대" : total === 1 ? "device" : "devices"}</span>
            </span>
          )}
        </div>

        <div className="rc-fleet-tools__controls">
          <div className="rc-fleet-tools__segment" role="group" aria-label={t("보기 방식", "View mode")}>
            <button type="button" aria-pressed={view === "list"} aria-label={t("목록 보기", "List view")}
              title={t("목록", "List")} data-testid="fleet-view-list" onClick={() => onView("list")}>
              <ListIcon />
              <span className="rc-fleet-tools__segment-label">{t("목록", "List")}</span>
            </button>
            <button type="button" aria-pressed={view === "grid"} aria-label={t("그리드 보기", "Grid view")}
              title={t("그리드", "Grid")} data-testid="fleet-view-grid" onClick={() => onView("grid")}>
              <IconGrid size={16} />
              <span className="rc-fleet-tools__segment-label">{t("그리드", "Grid")}</span>
            </button>
          </div>

          {searchOpen ? (
            <form id={searchId} className="rc-fleet-tools__search-form" role="search"
              aria-label={t("장치 검색", "Search devices")} {...imeForm} onSubmit={submitSearch}>
              <button type="submit" className="rc-fleet-tools__search-submit"
                aria-label={t("검색", "Search")} title={t("검색", "Search")}>
                <IconSearch size={15} />
              </button>
              <input ref={searchInput} className="rc-fleet-tools__search-input" type="search"
                data-testid="fleet-search-input"
                aria-label={t("이름, 별칭, 그룹, 담당자, 버전, 태그 검색", "Search name, alias, group, owner, version, tags")}
                placeholder={t("이름, 별칭, 그룹, 담당자, 버전, 태그 검색", "Search name, alias, group, owner, version, tags")}
                value={draft} autoComplete="off" spellCheck={false}
                onChange={event => setDraft(event.currentTarget.value)}
                onKeyDown={event => {
                  if (event.key === "Enter" && !isImeKey(event.nativeEvent, event.nativeEvent.isComposing)) {
                    event.preventDefault();
                    applySearchDraft();
                    return;
                  }
                  if (event.key !== "Escape" || isImeKey(event.nativeEvent, event.nativeEvent.isComposing)) return;
                  event.preventDefault();
                  event.stopPropagation();
                  closeSearch(true);
                }} />
              <button type="button" className="rc-fleet-tools__search-close"
                aria-label={t("검색 닫기", "Close search")} title={t("검색 닫기", "Close search")}
                onClick={() => closeSearch(true)}>
                <IconClose size={14} />
              </button>
            </form>
          ) : (
            <button ref={searchButton} type="button" className="rc-fleet-tools__icon-button"
              data-active={filters.q !== "" ? "true" : undefined}
              aria-label={t("검색", "Search")} aria-expanded={false} aria-controls={searchId}
              title={filters.q !== "" ? t(`검색어 적용 중: ${filters.q}`, `Search active: ${filters.q}`) : t("검색", "Search")}
              data-testid="fleet-search-toggle" onClick={() => openSearch(false)}>
              <IconSearch size={16} />
              {filters.q !== "" && <span className="rc-fleet-tools__active-dot" aria-hidden="true" />}
            </button>
          )}

          <div className="rc-fleet-tools__action">
            <button ref={filterTrigger} type="button" className="rc-fleet-tools__button"
              aria-haspopup="dialog" aria-expanded={openPopover === "filters"}
              aria-controls={openPopover === "filters" ? filterPopoverId : undefined}
              data-active={scopeFilterCount > 0 ? "true" : undefined}
              title={scopeFilterCount > 0
                ? t(`사업장·그룹·OS 필터 ${scopeFilterCount}개 적용 중`, `${scopeFilterCount} site, group, or OS filters active`)
                : t("필터", "Filter")}
              data-testid="fleet-filter-toggle"
              onClick={() => { setMoreOpen(false); setOpenPopover(current => current === "filters" ? null : "filters"); }}>
              <IconSliders size={16} />
              <span className="rc-fleet-tools__button-label">{t("필터", "Filters")}</span>
              {scopeFilterCount > 0 && <span className="rc-fleet-tools__badge" aria-hidden="true">{scopeFilterCount}</span>}
            </button>
            {openPopover === "filters" && (
              <div ref={popoverRef} id={filterPopoverId} className="rc-fleet-tools__popover" role="dialog"
                aria-labelledby={filterTitleId} tabIndex={-1} data-testid="fleet-filter-popover">
                <div className="rc-fleet-tools__popover-head">
                  <h2 id={filterTitleId}>{t("필터", "Filters")}</h2>
                  <button type="button" className="rc-fleet-tools__popover-close" aria-label={t("닫기", "Close")}
                    onClick={() => closePopover(true)}>
                    <IconClose size={15} />
                  </button>
                </div>
                <div className="rc-fleet-tools__fields">
                  <label className="rc-fleet-tools__field">
                    <span>{t("사업장", "Site")}</span>
                    <select data-testid="fleet-filter-site" value={filters.site ?? ""}
                      onChange={event => selectSite(event.currentTarget.value)}>
                      <option value="">{t("모든 사업장", "All sites")}</option>
                      {scope.sites.map(site => <option key={site.id} value={site.id}>{site.label}</option>)}
                    </select>
                  </label>
                  <label className="rc-fleet-tools__field">
                    <span>{t("그룹", "Group")}</span>
                    <select data-testid="fleet-filter-group" value={filters.group ?? ""}
                      onChange={event => selectGroup(event.currentTarget.value)}>
                      <option value="">{t("모든 그룹", "All groups")}</option>
                      {groups.map(group => {
                        const duplicate = filters.site === null &&
                          groups.some(other => other.id !== group.id && other.label === group.label);
                        const siteLabel = duplicate
                          ? scope.sites.find(site => site.id === group.siteId)?.label ?? group.siteId
                          : null;
                        return (
                          <option key={group.id} value={group.id}>
                            {group.label}{siteLabel === null ? "" : ` · ${siteLabel}`}
                          </option>
                        );
                      })}
                    </select>
                  </label>
                  <label className="rc-fleet-tools__field">
                    <span>OS</span>
                    <select data-testid="fleet-filter-os" value={filters.os ?? ""}
                      onChange={event => selectOs(event.currentTarget.value)}>
                      <option value="">{t("모든 OS", "All OS")}</option>
                      {scope.os.map(option => (
                        <option key={option.id} value={option.id}>
                          {osOptionLabel(option.id, option.label, ko)}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <p className="rc-fleet-tools__applied" data-active={scopeFilterCount > 0 ? "true" : undefined} role="status">
                  {scopeFilterCount > 0
                    ? t(`사업장·그룹·OS 필터 ${scopeFilterCount}개 적용 중`,
                      `${scopeFilterCount} ${scopeFilterCount === 1 ? "site, group, or OS filter" : "site, group, or OS filters"} active`)
                    : t("사업장·그룹·OS 필터 없음", "No site, group, or OS filters")}
                </p>
                <div className="rc-fleet-tools__popover-foot">
                  <button type="button" className="rc-fleet-tools__reset" data-testid="fleet-filter-reset"
                    disabled={scopeFilterCount === 0} onClick={resetScopeFilters}>
                    {t("필터 초기화", "Reset filters")}
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className="rc-fleet-tools__action">
            <button ref={columnsTrigger} type="button" className="rc-fleet-tools__button"
              aria-haspopup="dialog" aria-expanded={openPopover === "columns"}
              aria-controls={openPopover === "columns" ? columnsPopoverId : undefined}
              data-active={hiddenCount > 0 ? "true" : undefined}
              title={hiddenCount > 0
                ? t(`열 설정 · ${hiddenCount}개 열 숨김`, `Column settings · ${hiddenCount} hidden`)
                : t("열 설정", "Column settings")}
              data-testid="fleet-columns-toggle"
              onClick={() => { setMoreOpen(false); setOpenPopover(current => current === "columns" ? null : "columns"); }}>
              <IconSettings size={16} />
              <span className="rc-fleet-tools__button-label">{t("열 설정", "Columns")}</span>
              {hiddenCount > 0 && <span className="rc-fleet-tools__badge" aria-hidden="true">{hiddenCount}</span>}
            </button>
            {openPopover === "columns" && (
              <div ref={popoverRef} id={columnsPopoverId} className="rc-fleet-tools__popover rc-fleet-tools__popover--columns"
                role="dialog" aria-labelledby={columnsTitleId} tabIndex={-1} data-testid="fleet-columns-popover">
                <div className="rc-fleet-tools__popover-head">
                  <h2 id={columnsTitleId}>{t("열 설정", "Column settings")}</h2>
                  <button type="button" className="rc-fleet-tools__popover-close" aria-label={t("닫기", "Close")}
                    onClick={() => closePopover(true)}>
                    <IconClose size={15} />
                  </button>
                </div>
                <fieldset className="rc-fleet-tools__checks">
                  <legend>{t("표시할 열", "Visible columns")}</legend>
                  {COLUMN_KEYS.map(key => {
                    const visible = !hiddenColumns.includes(key);
                    return (
                      <label key={key} className="rc-fleet-tools__check">
                        <input type="checkbox" data-testid={`fleet-column-${key}`} checked={visible}
                          onChange={() => toggleColumn(key)} />
                        <span>{ko ? COLUMN_LABELS[key].ko : COLUMN_LABELS[key].en}</span>
                      </label>
                    );
                  })}
                </fieldset>
                <p className="rc-fleet-tools__applied" data-active={hiddenCount > 0 ? "true" : undefined} role="status">
                  {hiddenCount > 0
                    ? t(`${hiddenCount}개 열 숨김`, `${hiddenCount} ${hiddenCount === 1 ? "column" : "columns"} hidden`)
                    : t("모든 열 표시 중", "All columns visible")}
                </p>
              </div>
            )}
          </div>
        </div>
      </div>

      <div ref={tabsRootRef} className="rc-fleet-tools__tabs">
        <div ref={tabListRef} className="rc-fleet-tools__tablist" role="tablist" aria-label={t("보고 상태", "Report status")}>
          {mainTabs.map((tab, index) => {
            const selected = tabSelected(tab);
            const count = tabCount(tab);
            return (
              <button key={tab.key} ref={element => { tabRefs.current[index] = element; }} type="button"
                role="tab" aria-selected={selected} tabIndex={index === focusableMainIndex ? 0 : -1}
                className="rc-fleet-tools__tab" data-status={tab.key}
                title={tab.title ?? undefined}
                data-testid={`fleet-tab-${tab.key}`} onClick={() => selectTab(tab)}
                onKeyDown={event => handleTabKeyDown(event, index)}>
                <span className="rc-fleet-tools__tab-label">{tab.label}</span>
                <span className="rc-fleet-tools__count" data-testid={`fleet-count-${tab.key}`}>
                  {count === null ? "—" : formatNumber.format(count)}
                </span>
                {tab.kind === "attention" && attentionUnknown !== null && attentionUnknown > 0 && (
                  <span className="rc-fleet-tools__unknown" data-testid="fleet-attention-unknown">
                    {t(`미확인 ${formatNumber.format(attentionUnknown)}`, `${formatNumber.format(attentionUnknown)} unknown`)}
                  </span>
                )}
              </button>
            );
          })}
        </div>
        {moreTabs.length > 0 && (
          <div className="rc-fleet-tools__more">
            <button ref={moreTriggerRef} type="button" className="rc-fleet-tools__more-trigger"
              aria-haspopup="menu" aria-expanded={moreOpen}
              aria-controls={moreOpen ? moreMenuId : undefined}
              data-active={selectedExtra !== null ? "true" : undefined}
              aria-label={selectedExtra
                ? t(`더보기, 현재 ${selectedExtra.label} 선택됨`, `More, ${selectedExtra.label} selected`)
                : t("보고 상태 더보기", "More report statuses")}
              title={selectedExtra
                ? t(`더보기 · 현재 ${selectedExtra.label}`, `More · ${selectedExtra.label} selected`)
                : t("더보기", "More")}
              data-testid="fleet-tab-more"
              onClick={toggleMore} onKeyDown={handleMoreKeyDown}>
              <MoreIcon />
              <span className="rc-fleet-tools__more-label">{t("더보기", "More")}</span>
              {selectedExtra && <span className="rc-fleet-tools__more-dot" aria-hidden="true" />}
            </button>
            {moreOpen && (
              <div ref={moreMenuRef} id={moreMenuId} className="rc-fleet-tools__more-menu" role="menu"
                aria-label={t("추가 보고 상태", "More report statuses")} tabIndex={-1} data-testid="fleet-tabs-more-menu">
                {moreTabs.map((tab, index) => {
                  const selected = tabSelected(tab);
                  const count = tabCount(tab);
                  return (
                    <button key={tab.key} ref={element => { moreItemRefs.current[index] = element; }} type="button"
                      role="menuitemradio" aria-checked={selected} tabIndex={-1}
                      className="rc-fleet-tools__more-item" data-status={tab.key} title={tab.title ?? undefined}
                      data-testid={`fleet-tab-${tab.key}`} onClick={() => chooseExtraTab(tab)}
                      onKeyDown={event => handleMoreItemKeyDown(event, index)}>
                      <span className="rc-fleet-tools__more-item-label">{tab.label}</span>
                      <span className="rc-fleet-tools__count" data-testid={`fleet-count-${tab.key}`}>
                        {count === null ? "—" : formatNumber.format(count)}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {outages !== null && (
        <div className="rc-fleet-tools__outage" role="status" data-testid="fleet-outage">
          <IconWarn size={16} />
          <div className="rc-fleet-tools__outage-body">
            <strong>{t("일부 사업장의 보고 수집이 지연되고 있습니다", "Report collection is delayed for some sites")}</strong>
            <ul>
              {outages.map(outage => (
                <li key={outage.site.id}>
                  {outage.site.label} · {t("마지막 확인", "Last confirmed")}{" "}
                  {outage.lastConfirmedAt === null ? t("미확인", "Unknown") : (
                    <><time dateTime={outage.lastConfirmedAt} title={outage.lastConfirmedAt}>
                      {formatTimestamp(outage.lastConfirmedAt, formatTime)}
                    </time> KST</>
                  )}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </section>
  );
}
