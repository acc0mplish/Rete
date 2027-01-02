// Live collaboration rooms: same-origin, authenticated organization users only.
// Chat and invitations only; this surface never grants remote device, screen or
// input access. Nothing is persisted in browser storage and invite codes are
// never placed in the URL.
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import "./LiveRooms.css";

type RoomMember = { id: string; label: string; canChat: boolean };
type RoomMessage = { id: string; memberId: string; text: string; at: number };
type RoomPointer = { x: number; y: number };
type Room = {
  id: string;
  title: string;
  hostId: string;
  selfId: string;
  expiresAt: number;
  members: RoomMember[];
  messages: RoomMessage[];
  controllerId: string;
  requests: string[];
  pointer: RoomPointer | null;
};
type Invite = { code: string; roomId: string; expiresAt: number };
type ErrorCode =
  | "network"
  | "bad"
  | "conflict"
  | "gone"
  | "rate"
  | "denied"
  | "auth"
  | "server";
type NoticeCode = "created" | "joined" | "left" | "ended" | "copied";
type Phase = "loading" | "ready" | "failed" | "signedout";
type Discovery = "pending" | "ready" | "signedout" | "unavailable";
type MutationResult = { ok: true; data: unknown } | { ok: false };
type ListOutcome =
  | { ok: true; rooms: Room[]; canHost: boolean; rev: string }
  | { ok: false; reason: "blocked" | "stale" | "auth" }
  | { ok: false; reason: "error"; code: ErrorCode };

const POLL_MS = 3000;
const TITLE_MAX = 60;
const TEXT_MAX = 500;
const MEMBER_MAX = 16;
const INVITE_FALLBACK_MS = 5 * 60 * 1000;
const ROOMS_URL = "/api/management/rooms";
const ME_URL = "/api/management/me";

class RoomError extends Error {
  status: number;
  constructor(status: number, message?: string) {
    super(message ?? "");
    this.name = "RoomError";
    this.status = status;
  }
}

function toRoomError(error: unknown): RoomError {
  return error instanceof RoomError ? error : new RoomError(0, "");
}

function errorCodeFor(status: number): ErrorCode {
  if (status === 400) return "bad";
  if (status === 401) return "auth";
  if (status === 403) return "denied";
  if (status === 404) return "gone";
  if (status === 409) return "conflict";
  if (status === 429) return "rate";
  if (status === 0) return "network";
  return "server";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function normalizeMember(value: unknown): RoomMember | null {
  if (!isRecord(value) || typeof value.id !== "string" || value.id.length === 0) {
    return null;
  }
  return {
    id: value.id,
    label: typeof value.label === "string" ? value.label : value.id,
    canChat: value.canChat === true,
  };
}

function normalizeMessage(value: unknown): RoomMessage | null {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    typeof value.memberId !== "string" ||
    typeof value.text !== "string"
  ) {
    return null;
  }
  return {
    id: value.id,
    memberId: value.memberId,
    text: value.text,
    at: finiteNumber(value.at, 0),
  };
}

function normalizeRoom(value: unknown): Room | null {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    value.id.length === 0 ||
    typeof value.hostId !== "string" ||
    typeof value.selfId !== "string"
  ) {
    return null;
  }
  const members = Array.isArray(value.members)
    ? value.members
        .map(normalizeMember)
        .filter((member): member is RoomMember => member !== null)
    : [];
  const messages = Array.isArray(value.messages)
    ? value.messages
        .map(normalizeMessage)
        .filter((message): message is RoomMessage => message !== null)
    : [];
  const memberIds = new Set(members.map((member) => member.id));
  const hostId = value.hostId;
  const controllerId =
    typeof value.controllerId === "string" && memberIds.has(value.controllerId)
      ? value.controllerId
      : hostId;
  const requests: string[] = [];
  if (Array.isArray(value.requests)) {
    const seen = new Set<string>();
    for (const item of value.requests) {
      if (
        typeof item !== "string" ||
        item.length === 0 ||
        item === hostId ||
        !memberIds.has(item) ||
        seen.has(item)
      ) {
        continue;
      }
      seen.add(item);
      requests.push(item);
    }
  }
  let pointer: RoomPointer | null = null;
  const rawPointer = value.pointer;
  if (isRecord(rawPointer)) {
    const x = rawPointer.x;
    const y = rawPointer.y;
    if (
      typeof x === "number" &&
      typeof y === "number" &&
      Number.isInteger(x) &&
      Number.isInteger(y) &&
      x >= 0 &&
      x <= 100 &&
      y >= 0 &&
      y <= 100
    ) {
      pointer = { x, y };
    }
  }
  return {
    id: value.id,
    title: typeof value.title === "string" ? value.title : "",
    hostId,
    selfId: value.selfId,
    expiresAt: finiteNumber(value.expiresAt, 0),
    members,
    messages,
    controllerId,
    requests,
    pointer,
  };
}

function parseRoomList(
  data: unknown,
): { rooms: Room[]; canHost: boolean } | null {
  if (!isRecord(data) || !Array.isArray(data.rooms)) return null;
  const rooms = data.rooms
    .map(normalizeRoom)
    .filter((room): room is Room => room !== null);
  return { rooms, canHost: data.canHost === true };
}

function roomFromResult(data: unknown): Room | null {
  return isRecord(data) ? normalizeRoom(data.room) : null;
}

async function postRooms(
  revision: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(ROOMS_URL, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: {
        "Content-Type": "application/json",
        "X-Rete-Scope-Revision": revision,
      },
      body: JSON.stringify(body),
    });
  } catch {
    throw new RoomError(0, "network");
  }
  if (!response.ok) throw new RoomError(response.status, "");
  try {
    return (await response.json()) as unknown;
  } catch {
    throw new RoomError(502, "invalid");
  }
}

function canDiscoverRevision(): boolean {
  if (typeof window === "undefined" || typeof window.location === "undefined") {
    return false;
  }
  if (window.location.protocol !== "https:") return false;
  const scope = window as unknown as Record<string, unknown>;
  if ("__TAURI__" in scope || "__TAURI_INTERNALS__" in scope) return false;
  if (
    typeof navigator !== "undefined" &&
    typeof navigator.userAgent === "string" &&
    /\btauri\b/i.test(navigator.userAgent)
  ) {
    return false;
  }
  return true;
}

async function fetchDiscoveredRevision(
  signal: AbortSignal,
): Promise<{ state: Discovery; revision: string | null }> {
  let response: Response;
  try {
    response = await fetch(ME_URL, {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json" },
      signal,
    });
  } catch {
    return { state: "unavailable", revision: null };
  }
  if (response.status === 401 || response.status === 403) {
    return { state: "signedout", revision: null };
  }
  if (!response.ok) return { state: "unavailable", revision: null };
  let data: unknown = null;
  try {
    data = (await response.json()) as unknown;
  } catch {
    return { state: "unavailable", revision: null };
  }
  const revision =
    isRecord(data) &&
    typeof data.scopeRevision === "string" &&
    data.scopeRevision.length > 0
      ? data.scopeRevision
      : null;
  return revision
    ? { state: "ready", revision }
    : { state: "unavailable", revision: null };
}

function roomIncludesSelf(room: Room): boolean {
  return room.members.some((member) => member.id === room.selfId);
}

// A missing local deadline (0) is not treated as expired; the server list stays authoritative.
function isRoomLive(room: Room, now = Date.now()): boolean {
  return room.expiresAt <= 0 || room.expiresAt > now;
}

function formatClock(at: number, ko: boolean): string {
  if (!Number.isFinite(at) || at <= 0) return "";
  try {
    return new Date(at).toLocaleTimeString(ko ? "ko-KR" : "en-US", {
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

export function LiveRooms({
  ko,
  revision,
}: {
  ko: boolean;
  revision?: string;
}) {
  const headingId = useId();
  const roomTitleId = useId();
  const joinCodeId = useId();
  const chatTextId = useId();
  const membersLabelId = useId();
  const chatLabelId = useId();
  const controlLabelId = useId();
  const listRoomNameId = useId();

  const [discovered, setDiscovered] = useState<string | null>(null);
  const [discovery, setDiscovery] = useState<Discovery>("pending");
  const [phase, setPhase] = useState<Phase>("loading");
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [canHost, setCanHost] = useState(false);
  const [active, setActive] = useState<Room | null>(null);
  const [invite, setInvite] = useState<Invite | null>(null);
  const [title, setTitle] = useState("");
  const [joinCode, setJoinCode] = useState("");
  const [text, setText] = useState("");
  const [error, setError] = useState<{ code: ErrorCode } | null>(null);
  const [notice, setNotice] = useState<NoticeCode | null>(null);
  const [busy, setBusy] = useState(false);
  const [, setExpiryTick] = useState(0);

  const genRef = useRef(0);
  const reqSeqRef = useRef(0);
  const pendingListRef = useRef<{ gen: number; seq: number } | null>(null);
  const mountedRef = useRef(true);
  const authRef = useRef(false);
  const effectiveRef = useRef<string | null>(null);
  const loadedForRef = useRef<string | null>(null);
  const activeRef = useRef<Room | null>(null);
  const busyRef = useRef(false);
  const mutatingRef = useRef(0);
  const errorSourceRef = useRef<"poll" | "action" | null>(null);
  const messagesRef = useRef<HTMLDivElement | null>(null);

  const explicit =
    typeof revision === "string" && revision.length > 0 ? revision : null;
  const effective = explicit ?? discovered;

  // Any change of scope generation invalidates in-flight work from the old one.
  if (effectiveRef.current !== effective) {
    effectiveRef.current = effective;
    genRef.current += 1;
    pendingListRef.current = null;
    authRef.current = effective !== null;
    loadedForRef.current = null;
    activeRef.current = null;
    busyRef.current = false;
    mutatingRef.current = 0;
    errorSourceRef.current = null;
  }

  const updateActive = useCallback((room: Room | null) => {
    const previous = activeRef.current;
    const previousId = previous ? previous.id : null;
    const nextId = room ? room.id : null;
    activeRef.current = room;
    setActive(room);
    if (previousId !== nextId) {
      // Clearing or switching rooms invalidates the previous room's draft
      // and invite; same-room updates keep what the user has typed.
      setText("");
      setInvite(null);
    }
  }, []);

  const authLost = useCallback(() => {
    genRef.current += 1;
    pendingListRef.current = null;
    authRef.current = false;
    loadedForRef.current = null;
    activeRef.current = null;
    busyRef.current = false;
    mutatingRef.current = 0;
    errorSourceRef.current = null;
    setActive(null);
    setInvite(null);
    setRooms([]);
    setCanHost(false);
    setBusy(false);
    setError(null);
    setNotice(null);
    setLoadedFor(null);
    setPhase("signedout");
  }, []);

  const requestList = useCallback(async (): Promise<ListOutcome> => {
    const rev = effectiveRef.current;
    if (!rev || !authRef.current) return { ok: false, reason: "blocked" };
    const gen = genRef.current;
    const seq = ++reqSeqRef.current;
    pendingListRef.current = { gen, seq };
    try {
      const data = await postRooms(rev, { action: "list" });
      if (
        !mountedRef.current ||
        gen !== genRef.current ||
        seq !== reqSeqRef.current
      ) {
        return { ok: false, reason: "stale" };
      }
      const parsed = parseRoomList(data);
      if (!parsed) throw new RoomError(502, "invalid");
      return { ok: true, rooms: parsed.rooms, canHost: parsed.canHost, rev };
    } catch (caught) {
      if (
        !mountedRef.current ||
        gen !== genRef.current ||
        seq !== reqSeqRef.current
      ) {
        return { ok: false, reason: "stale" };
      }
      const failure = toRoomError(caught);
      if (failure.status === 401 || failure.status === 403) {
        authLost();
        return { ok: false, reason: "auth" };
      }
      return { ok: false, reason: "error", code: errorCodeFor(failure.status) };
    } finally {
      const pending = pendingListRef.current;
      if (pending && pending.gen === gen && pending.seq === seq) {
        pendingListRef.current = null;
      }
    }
  }, [authLost]);

  const applyList = useCallback(
    (rooms: Room[], canHost: boolean, rev: string) => {
      setRooms(rooms);
      setCanHost(canHost);
      loadedForRef.current = rev;
      setLoadedFor(rev);
      setPhase("ready");
      if (errorSourceRef.current === "poll") {
        errorSourceRef.current = null;
        setError(null);
      }
      const current = activeRef.current;
      if (current) {
        const now = Date.now();
        const fresh = rooms.find((room) => room.id === current.id) ?? null;
        if (fresh && roomIncludesSelf(fresh) && isRoomLive(fresh, now)) {
          updateActive(fresh);
        } else {
          // A fresh authoritative list that omits the active room or this
          // user, or shows it expired, clears it even if it was never listed.
          updateActive(null);
        }
      }
    },
    [updateActive],
  );

  const pollOnce = useCallback(async (force = false) => {
    const rev = effectiveRef.current;
    if (!rev || !authRef.current || mutatingRef.current > 0) return;
    if (!force) {
      // A background tick must not supersede a still-current list request, or
      // its response would be discarded as stale while it is still in flight.
      const pending = pendingListRef.current;
      if (
        pending &&
        pending.gen === genRef.current &&
        pending.seq === reqSeqRef.current
      ) {
        return;
      }
    }
    const outcome = await requestList();
    if (outcome.ok) {
      applyList(outcome.rooms, outcome.canHost, outcome.rev);
      return;
    }
    if (outcome.reason !== "error") return;
    errorSourceRef.current = "poll";
    setError({ code: outcome.code });
    if (loadedForRef.current !== rev) setPhase("failed");
  }, [applyList, requestList]);

  const mutate = useCallback(
    async (
      body: Record<string, unknown>,
      authOn403 = false,
    ): Promise<MutationResult> => {
      const rev = effectiveRef.current;
      if (!rev || !authRef.current || busyRef.current) return { ok: false };
      busyRef.current = true;
      mutatingRef.current += 1;
      const gen = genRef.current;
      const seq = ++reqSeqRef.current;
      errorSourceRef.current = "action";
      setError(null);
      setNotice(null);
      setBusy(true);
      try {
        const data = await postRooms(rev, body);
        if (
          !mountedRef.current ||
          gen !== genRef.current ||
          seq !== reqSeqRef.current
        ) {
          return { ok: false };
        }
        return { ok: true, data };
      } catch (caught) {
        if (!mountedRef.current || gen !== genRef.current) return { ok: false };
        const failure = toRoomError(caught);
        if (failure.status === 401 || (authOn403 && failure.status === 403)) {
          authLost();
          return { ok: false };
        }
        if (seq !== reqSeqRef.current) return { ok: false };
        if (failure.status === 404) {
          // Only a direct 404 for the room currently open clears it; a 404 for
          // a member-targeted action (departed guest) and other unrelated misses
          // are left to the authoritative list poll.
          const current = activeRef.current;
          if (
            current &&
            typeof body.id === "string" &&
            body.id === current.id &&
            body.memberId === undefined
          ) {
            updateActive(null);
          }
        }
        errorSourceRef.current = "action";
        setError({ code: errorCodeFor(failure.status) });
        return { ok: false };
      } finally {
        if (gen === genRef.current) {
          mutatingRef.current = Math.max(0, mutatingRef.current - 1);
          if (mutatingRef.current === 0) {
            busyRef.current = false;
            if (mountedRef.current) setBusy(false);
          }
        }
      }
    },
    [authLost, updateActive],
  );

  // Mount lifecycle: blocks state writes after unmount and re-arms auth in
  // React strict-mode double mounts.
  useEffect(() => {
    mountedRef.current = true;
    if (effectiveRef.current) authRef.current = true;
    return () => {
      mountedRef.current = false;
      genRef.current += 1;
      pendingListRef.current = null;
      authRef.current = false;
    };
  }, []);

  // Without an explicit revision, discover it from /me on https web builds only.
  useEffect(() => {
    if (explicit) {
      setDiscovered(null);
      setDiscovery("ready");
      return;
    }
    setDiscovered(null);
    if (!canDiscoverRevision()) {
      setDiscovery("unavailable");
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    setDiscovery("pending");
    void (async () => {
      const result = await fetchDiscoveredRevision(controller.signal);
      if (cancelled || controller.signal.aborted) return;
      if (result.state === "ready" && result.revision) {
        setDiscovered(result.revision);
        setDiscovery("ready");
      } else {
        setDiscovery(
          result.state === "signedout" ? "signedout" : "unavailable",
        );
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [explicit]);

  // Reset all room data whenever the scope changes, then poll every 3s.
  useEffect(() => {
    setRooms([]);
    setCanHost(false);
    updateActive(null);
    setInvite(null);
    setError(null);
    setNotice(null);
    errorSourceRef.current = null;
    setTitle("");
    setJoinCode("");
    setText("");
    setBusy(false);
    busyRef.current = false;
    loadedForRef.current = null;
    setLoadedFor(null);
    if (!effective) {
      setPhase("loading");
      return;
    }
    setPhase("loading");
    void pollOnce();
    const timer = window.setInterval(() => {
      void pollOnce();
    }, POLL_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [effective, pollOnce, updateActive]);

  // Expire a displayed invite code locally if its five minutes elapse.
  useEffect(() => {
    if (!invite) return;
    const remaining = invite.expiresAt - Date.now();
    if (remaining <= 0) {
      setInvite(null);
      return;
    }
    const timer = window.setTimeout(
      () => {
        setInvite((current) =>
          current && current.expiresAt <= Date.now() ? null : current,
        );
      },
      Math.min(remaining + 50, 2147483647),
    );
    return () => {
      window.clearTimeout(timer);
    };
  }, [invite]);

  // Re-render when room deadlines pass so availability reflects local expiry
  // between list polls, and drop an expired active room even when repeated
  // list polls fail so stale history and drafts are not exposed.
  useEffect(() => {
    let timer = 0;
    let cancelled = false;
    const clearExpiredActive = () => {
      const current = activeRef.current;
      if (current && !isRoomLive(current)) {
        updateActive(null);
      }
    };
    clearExpiredActive();
    const schedule = () => {
      const now = Date.now();
      const current = activeRef.current;
      let next = Infinity;
      for (const room of rooms) {
        if (room.expiresAt > now && room.expiresAt < next) {
          next = room.expiresAt;
        }
      }
      if (current && current.expiresAt > now && current.expiresAt < next) {
        next = current.expiresAt;
      }
      if (!Number.isFinite(next)) return;
      timer = window.setTimeout(
        () => {
          if (cancelled) return;
          clearExpiredActive();
          setExpiryTick((tick) => tick + 1);
          schedule();
        },
        Math.min(Math.max(0, next - now) + 50, 2147483647),
      );
    };
    schedule();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [rooms, active, updateActive]);

  const messageCount = active ? active.messages.length : 0;
  const activeId = active ? active.id : "";
  useEffect(() => {
    const box = messagesRef.current;
    if (box) box.scrollTop = box.scrollHeight;
  }, [activeId, messageCount]);

  const inviteLive =
    invite && active && invite.roomId === active.id
      ? invite.expiresAt > Date.now()
        ? invite
        : null
      : null;

  const syncFromResponse = (room: Room | null) => {
    if (room && roomIncludesSelf(room) && isRoomLive(room)) {
      updateActive(room);
    } else {
      updateActive(null);
    }
  };

  const onCreate = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = title.trim();
    if (!trimmed || busyRef.current) return;
    const result = await mutate({
      action: "create",
      title: trimmed.slice(0, TITLE_MAX),
    });
    if (result.ok) {
      const room = roomFromResult(result.data);
      syncFromResponse(room);
      setTitle("");
      setNotice("created");
    }
    void pollOnce();
  };

  const onJoin = async (event: FormEvent) => {
    event.preventDefault();
    const code = joinCode.trim();
    if (!code || busyRef.current) return;
    const result = await mutate({ action: "join", invite: code });
    if (result.ok) {
      const room = roomFromResult(result.data);
      syncFromResponse(room);
      setJoinCode("");
      setNotice("joined");
    }
    void pollOnce();
  };

  const onOpen = async (roomId: string) => {
    if (!effectiveRef.current || !authRef.current || busyRef.current) return;
    const listed = rooms.find((room) => room.id === roomId) ?? null;
    if (!listed || !roomIncludesSelf(listed) || !isRoomLive(listed)) return;
    const gen = genRef.current;
    const previousId = activeRef.current?.id ?? null;
    busyRef.current = true;
    mutatingRef.current += 1;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const outcome = await requestList();
      if (!mountedRef.current || gen !== genRef.current) return;
      if (!outcome.ok) {
        if (outcome.reason === "error") {
          errorSourceRef.current = "action";
          setError({ code: outcome.code });
        }
        return;
      }
      applyList(outcome.rooms, outcome.canHost, outcome.rev);
      const fresh = outcome.rooms.find((room) => room.id === roomId) ?? null;
      if (!fresh || !roomIncludesSelf(fresh) || !isRoomLive(fresh)) return;
      if (previousId !== fresh.id) {
        setText("");
        setJoinCode("");
        setInvite(null);
      }
      updateActive(fresh);
    } finally {
      if (gen === genRef.current) {
        mutatingRef.current = Math.max(0, mutatingRef.current - 1);
        if (mutatingRef.current === 0) {
          busyRef.current = false;
          if (mountedRef.current) setBusy(false);
        }
      }
    }
  };

  const onInvite = async () => {
    const room = activeRef.current;
    if (!room || busyRef.current) return;
    const result = await mutate({ action: "invite", id: room.id });
    if (result.ok) {
      const data = isRecord(result.data) ? result.data : {};
      const next = normalizeRoom(data.room);
      syncFromResponse(next);
      const code = typeof data.invite === "string" ? data.invite : "";
      if (code && next) {
        const expiresAt = finiteNumber(
          data.expiresAt,
          Date.now() + INVITE_FALLBACK_MS,
        );
        setInvite({
          code,
          roomId: next.id,
          expiresAt:
            expiresAt > Date.now() ? expiresAt : Date.now() + INVITE_FALLBACK_MS,
        });
      } else if (!code) {
        setError({ code: "server" });
      }
    }
    void pollOnce();
  };

  const onChat = async (event: FormEvent) => {
    event.preventDefault();
    const room = activeRef.current;
    if (!room || busyRef.current || !text.trim()) return;
    const result = await mutate({
      action: "chat",
      id: room.id,
      text: text.slice(0, TEXT_MAX),
    });
    if (result.ok) {
      syncFromResponse(roomFromResult(result.data));
      setText("");
    }
    void pollOnce();
  };

  const onLeave = async () => {
    const room = activeRef.current;
    if (!room || busyRef.current) return;
    const result = await mutate({ action: "leave", id: room.id });
    if (result.ok) {
      syncFromResponse(roomFromResult(result.data));
      setNotice("left");
    }
    void pollOnce();
  };

  const onEnd = async () => {
    const room = activeRef.current;
    if (!room || busyRef.current) return;
    const result = await mutate({ action: "end", id: room.id });
    if (result.ok) {
      syncFromResponse(roomFromResult(result.data));
      setNotice("ended");
    }
    void pollOnce();
  };

  const onPermission = async (memberId: string, next: boolean) => {
    const room = activeRef.current;
    if (!room || busyRef.current) return;
    const result = await mutate({
      action: "permission",
      id: room.id,
      memberId,
      canChat: next,
    });
    if (result.ok) syncFromResponse(roomFromResult(result.data));
    void pollOnce();
  };

  const onRemove = async (memberId: string) => {
    const room = activeRef.current;
    if (!room || busyRef.current) return;
    const result = await mutate({ action: "remove", id: room.id, memberId });
    if (result.ok) syncFromResponse(roomFromResult(result.data));
    void pollOnce();
  };

  // Host-approved room control. These commands only move a pointer on the
  // shared room board; they never grant device, screen, or input access.
  const onControl = async (body: Record<string, unknown>) => {
    const room = activeRef.current;
    if (!room || busyRef.current) return;
    const result = await mutate({ ...body, id: room.id });
    if (result.ok) syncFromResponse(roomFromResult(result.data));
    void pollOnce();
  };

  const onPoint = async (x: number, y: number) => {
    const room = activeRef.current;
    if (!room || busyRef.current) return;
    if (room.controllerId !== room.selfId) return;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const px = Math.max(0, Math.min(100, Math.round(x)));
    const py = Math.max(0, Math.min(100, Math.round(y)));
    const result = await mutate({
      action: "point",
      id: room.id,
      x: px,
      y: py,
    });
    if (result.ok) syncFromResponse(roomFromResult(result.data));
    void pollOnce();
  };

  const onBoardClick = (event: MouseEvent<HTMLButtonElement>) => {
    const room = activeRef.current;
    if (!room || room.controllerId !== room.selfId || busyRef.current) return;
    const rect = event.currentTarget.getBoundingClientRect();
    let x = 50;
    let y = 50;
    if (rect.width > 0 && rect.height > 0) {
      x = ((event.clientX - rect.left) / rect.width) * 100;
      y = ((event.clientY - rect.top) / rect.height) * 100;
    }
    void onPoint(x, y);
  };

  const onBoardKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const room = activeRef.current;
    if (!room || room.controllerId !== room.selfId || busyRef.current) return;
    const step = event.shiftKey ? 10 : 5;
    const base = room.pointer ?? { x: 50, y: 50 };
    let next: RoomPointer | null = null;
    switch (event.key) {
      case "ArrowLeft":
        next = { x: base.x - step, y: base.y };
        break;
      case "ArrowRight":
        next = { x: base.x + step, y: base.y };
        break;
      case "ArrowUp":
        next = { x: base.x, y: base.y - step };
        break;
      case "ArrowDown":
        next = { x: base.x, y: base.y + step };
        break;
      case "Home":
        next = { x: 0, y: 0 };
        break;
      case "End":
        next = { x: 100, y: 100 };
        break;
      case "Enter":
      case " ":
        next = { x: base.x, y: base.y };
        break;
      default:
        return;
    }
    event.preventDefault();
    void onPoint(next.x, next.y);
  };

  const onCopyInvite = async () => {
    if (!inviteLive) return;
    try {
      const clip = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
      if (clip && typeof clip.writeText === "function") {
        await clip.writeText(inviteLive.code);
        setNotice("copied");
      }
    } catch {
      // Clipboard access is optional; the code stays visible on screen.
    }
  };

  const t = (koText: string, enText: string) => (ko ? koText : enText);

  const errorText: Record<ErrorCode, string> = {
    network: t(
      "서버에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요.",
      "Could not reach the server. Please try again.",
    ),
    bad: t(
      "요청을 처리하지 못했습니다. 입력 내용을 확인해 주세요.",
      "The request could not be processed. Please check your input.",
    ),
    conflict: t(
      "초대 코드가 이미 사용되었거나 룸 상태가 바뀌었습니다.",
      "The invite code was already used or the room changed.",
    ),
    gone: t(
      "룸 또는 초대 코드를 찾을 수 없습니다.",
      "The room or invite code could not be found.",
    ),
    rate: t(
      "요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.",
      "Too many requests. Please try again shortly.",
    ),
    denied: t(
      "이 작업을 수행할 권한이 없습니다.",
      "You do not have permission to do that.",
    ),
    auth: t(
      "로그인이 만료되었습니다. 다시 로그인해 주세요.",
      "Your session has ended. Please sign in again.",
    ),
    server: t(
      "서버에서 요청을 처리하지 못했습니다.",
      "The server could not complete the request.",
    ),
  };

  const noticeText: Record<NoticeCode, string> = {
    created: t("새 룸을 만들었습니다.", "Room created."),
    joined: t("룸에 참여했습니다.", "Joined the room."),
    left: t("룸에서 나갔습니다.", "You left the room."),
    ended: t("룸을 종료했습니다.", "Room ended."),
    copied: t("초대 코드를 복사했습니다.", "Invite code copied."),
  };

  const onRetry = () => {
    if (!effectiveRef.current || !authRef.current) return;
    errorSourceRef.current = "poll";
    setError(null);
    setPhase("loading");
    void pollOnce(true);
  };

  const ready =
    effective !== null && phase === "ready" && loadedFor === effective;
  const failed = effective !== null && phase === "failed";
  const signedOut =
    (effective !== null && phase === "signedout") ||
    (effective === null && discovery === "signedout");
  const unavailable =
    effective === null && !signedOut && discovery === "unavailable";
  const loading = !signedOut && !unavailable && !failed && !ready;

  const selfMember = active
    ? active.members.find((member) => member.id === active.selfId) ?? null
    : null;
  const isHost = active ? active.hostId === active.selfId : false;
  const canChat = active ? isHost || selfMember?.canChat === true : false;
  const controller = active
    ? active.members.find((member) => member.id === active.controllerId) ?? null
    : null;
  const isController = active ? active.controllerId === active.selfId : false;

  return (
    <section
      className="live-rooms"
      data-testid="live-rooms"
      aria-labelledby={headingId}
    >
      <header className="live-rooms-head">
        <h2 id={headingId}>{t("실시간 협업 룸", "Live collaboration rooms")}</h2>
        <p className="live-rooms-note">
          {t(
            "같은 사이트에 로그인한 조직 사용자끼리 채팅으로 협업합니다. 원격 기기·화면·입력 권한은 부여되지 않습니다.",
            "Organization users signed in to this site can collaborate in room chat. No remote device, screen, or input access is granted.",
          )}
        </p>
      </header>

      {error && ready && (
        <p
          className="live-rooms-banner live-rooms-error"
          role="alert"
          data-testid="room-error"
        >
          {errorText[error.code]}
        </p>
      )}
      {notice && (
        <p
          className="live-rooms-banner live-rooms-notice"
          role="status"
          data-testid="room-notice"
        >
          {noticeText[notice]}
        </p>
      )}

      {signedOut ? (
        <p
          className="live-rooms-status"
          role="status"
          data-testid="room-signed-out"
        >
          {t(
            "로그인이 필요합니다. 다시 로그인하면 협업 룸을 사용할 수 있습니다.",
            "You are signed out. Sign in again to use collaboration rooms.",
          )}
        </p>
      ) : unavailable ? (
        <p
          className="live-rooms-status"
          role="status"
          data-testid="room-unavailable"
        >
          {t(
            "이 환경에서는 협업 룸 서비스를 사용할 수 없습니다.",
            "Collaboration rooms are unavailable in this environment.",
          )}
        </p>
      ) : failed ? (
        <div className="live-rooms-status" data-testid="room-load-error">
          <p role="alert" data-testid="room-error">
            {errorText[error?.code ?? "server"]}
          </p>
          <button
            type="button"
            className="live-rooms-btn"
            data-testid="room-retry"
            onClick={onRetry}
          >
            {t("다시 시도", "Retry")}
          </button>
        </div>
      ) : loading ? (
        <p
          className="live-rooms-status"
          role="status"
          data-testid="room-loading"
        >
          {t("룸 정보를 불러오는 중…", "Loading rooms…")}
        </p>
      ) : (
        <div className="live-rooms-body">
          <div className="live-rooms-grid">
            <div className="live-rooms-panel">
              <h3>{t("룸 만들기", "Create a room")}</h3>
              {canHost ? (
                <form className="live-rooms-form" onSubmit={onCreate}>
                  <label className="live-rooms-sr" htmlFor={roomTitleId}>
                    {t("룸 제목", "Room title")}
                  </label>
                  <input
                    id={roomTitleId}
                    className="live-rooms-input"
                    data-testid="room-title"
                    type="text"
                    value={title}
                    maxLength={TITLE_MAX}
                    placeholder={t(
                      "룸 제목 (최대 60자)",
                      "Room title (up to 60 characters)",
                    )}
                    autoComplete="off"
                    onChange={(event) => setTitle(event.target.value)}
                    disabled={busy}
                  />
                  <button
                    type="submit"
                    className="live-rooms-btn live-rooms-btn--primary"
                    data-testid="room-create"
                    disabled={busy || title.trim().length === 0}
                  >
                    {t("룸 만들기", "Create room")}
                  </button>
                </form>
              ) : (
                <p className="live-rooms-hint">
                  {t(
                    "관리자만 새 룸을 만들 수 있습니다. 초대 코드로 참여할 수 있습니다.",
                    "Only administrators can create rooms. You can join with an invite code.",
                  )}
                </p>
              )}
              <form className="live-rooms-join" onSubmit={onJoin}>
                <label className="live-rooms-join-label" htmlFor={joinCodeId}>
                  {t("초대 코드로 참여", "Join with invite code")}
                </label>
                <div className="live-rooms-form">
                  <input
                    id={joinCodeId}
                    className="live-rooms-input"
                    data-testid="room-join-code"
                    type="text"
                    value={joinCode}
                    maxLength={128}
                    placeholder={t("초대 코드 붙여넣기", "Paste invite code")}
                    autoComplete="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    onChange={(event) => setJoinCode(event.target.value)}
                    disabled={busy}
                  />
                  <button
                    type="submit"
                    className="live-rooms-btn"
                    data-testid="room-join"
                    disabled={busy || joinCode.trim().length === 0}
                  >
                    {t("참여", "Join")}
                  </button>
                </div>
              </form>
            </div>

            <div className="live-rooms-panel">
              <h3>{t("열린 룸", "Rooms")}</h3>
              {rooms.length === 0 ? (
                <p className="live-rooms-hint">
                  {t("아직 열린 룸이 없습니다.", "No rooms yet.")}
                </p>
              ) : (
                <ul className="live-rooms-list">
                  {rooms.map((room, index) => {
                    const clock = formatClock(room.expiresAt, ko);
                    const nameId = `${listRoomNameId}-${index}`;
                    const openable = roomIncludesSelf(room) && isRoomLive(room);
                    return (
                      <li key={room.id} className="live-rooms-list-item">
                        <span id={nameId} className="live-rooms-room-name">
                          {room.title}
                        </span>
                        <span className="live-rooms-meta">
                          <span className="live-rooms-badge">
                            {room.hostId === room.selfId
                              ? t("호스트", "Host")
                              : t("게스트", "Guest")}
                          </span>
                          <span>
                            {room.members.length}/{MEMBER_MAX}
                          </span>
                          {clock && (
                            <span>
                              {t(`${clock} 만료`, `Expires ${clock}`)}
                            </span>
                          )}
                        </span>
                        {openable && (
                          <button
                            type="button"
                            className="live-rooms-btn live-rooms-btn--small live-rooms-open"
                            data-testid="room-open"
                            aria-describedby={nameId}
                            onClick={() => void onOpen(room.id)}
                            disabled={busy || !authRef.current}
                          >
                            {t("열기", "Open")}
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>

          {active && (
            <div className="live-rooms-room" data-testid="room-active">
              <div className="live-rooms-room-head">
                <div className="live-rooms-room-heading">
                  <h3 className="live-rooms-room-title">{active.title}</h3>
                  <p className="live-rooms-meta">
                    <span className="live-rooms-badge">
                      {isHost ? t("호스트", "Host") : t("게스트", "Guest")}
                    </span>
                    <span>
                      {active.members.length}/{MEMBER_MAX}
                    </span>
                    {formatClock(active.expiresAt, ko) && (
                      <span>
                        {t(
                          `${formatClock(active.expiresAt, ko)} 만료`,
                          `Expires ${formatClock(active.expiresAt, ko)}`,
                        )}
                      </span>
                    )}
                  </p>
                </div>
                <div className="live-rooms-room-actions">
                  {isHost && (
                    <button
                      type="button"
                      className="live-rooms-btn"
                      data-testid="room-invite"
                      onClick={() => void onInvite()}
                      disabled={busy}
                    >
                      {t("초대 코드 만들기", "Create invite code")}
                    </button>
                  )}
                  {isHost ? (
                    <button
                      type="button"
                      className="live-rooms-btn live-rooms-btn--danger"
                      data-testid="room-end"
                      onClick={() => void onEnd()}
                      disabled={busy}
                    >
                      {t("룸 종료", "End room")}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="live-rooms-btn"
                      data-testid="room-leave"
                      onClick={() => void onLeave()}
                      disabled={busy}
                    >
                      {t("나가기", "Leave room")}
                    </button>
                  )}
                </div>
              </div>

              {isHost && inviteLive && (
                <div className="live-rooms-invite">
                  <p className="live-rooms-invite-label">
                    {t(
                      "일회용 초대 코드 · 5분 후 만료",
                      "Single-use invite code · expires in 5 minutes",
                    )}
                  </p>
                  <div className="live-rooms-invite-row">
                    <code className="live-rooms-code" data-testid="room-code">
                      {inviteLive.code}
                    </code>
                    <button
                      type="button"
                      className="live-rooms-btn live-rooms-btn--small"
                      onClick={() => void onCopyInvite()}
                    >
                      {t("복사", "Copy")}
                    </button>
                  </div>
                  <p className="live-rooms-hint">
                    {t(
                      `${formatClock(inviteLive.expiresAt, ko)}까지 유효 · 한 번만 사용할 수 있습니다.`,
                      `Valid until ${formatClock(inviteLive.expiresAt, ko)} · can be used once.`,
                    )}
                  </p>
                </div>
              )}

              <div
                className="live-rooms-control"
                role="group"
                aria-labelledby={controlLabelId}
              >
                <div className="live-rooms-control-top">
                  <div className="live-rooms-control-heading">
                    <h4 id={controlLabelId}>
                      {t("공유 발표 보드 제어", "Shared board control")}
                    </h4>
                    <p className="live-rooms-hint">
                      {t(
                        "호스트가 승인한 컨트롤러 한 명만 이 룸의 공유 보드에 포인터를 표시할 수 있습니다. 보드 위 좌표만 공유되며 기기·화면·입력·파일 권한은 부여되지 않습니다.",
                        "Only one controller approved by the host can place a pointer on this room's shared board. Only board coordinates are shared; no device, screen, input, or file access is granted.",
                      )}
                    </p>
                  </div>
                  <p
                    className="live-rooms-control-status"
                    data-testid="room-controller"
                    aria-live="polite"
                  >
                    <span>{t("현재 컨트롤러", "Controller")}</span>
                    <strong>
                      {controller
                        ? controller.label
                        : t("알 수 없는 멤버", "Unknown member")}
                    </strong>
                    {isController && (
                      <span className="live-rooms-badge">
                        {t("나", "You")}
                      </span>
                    )}
                  </p>
                </div>

                <div className="live-rooms-control-actions">
                  {isHost ? (
                    <button
                      type="button"
                      className="live-rooms-btn live-rooms-btn--small"
                      data-testid="room-reclaim"
                      onClick={() =>
                        void onControl({ action: "reclaim-control" })
                      }
                      disabled={busy || active.controllerId === active.hostId}
                    >
                      {t("제어 회수", "Reclaim control")}
                    </button>
                  ) : isController ? (
                    <button
                      type="button"
                      className="live-rooms-btn live-rooms-btn--small"
                      data-testid="room-control-cancel"
                      onClick={() =>
                        void onControl({ action: "cancel-control" })
                      }
                      disabled={busy}
                    >
                      {t("제어 반납", "Yield control")}
                    </button>
                  ) : active.requests.includes(active.selfId) ? (
                    <span
                      className="live-rooms-hint"
                      data-testid="room-control-pending"
                    >
                      {t(
                        "제어 요청을 기다리는 중입니다.",
                        "Waiting for the host to respond to your request.",
                      )}
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="live-rooms-btn live-rooms-btn--small"
                      data-testid="room-control-request"
                      onClick={() =>
                        void onControl({ action: "request-control" })
                      }
                      disabled={busy}
                    >
                      {t("제어 요청", "Request control")}
                    </button>
                  )}
                </div>

                {active.requests.length > 0 && (
                  <div className="live-rooms-requests-wrap">
                    <h5 className="live-rooms-requests-title">
                      {t("제어 요청", "Control requests")}
                    </h5>
                    <ul className="live-rooms-requests">
                      {active.requests.map((memberId) => {
                        const member = active.members.find(
                          (item) => item.id === memberId,
                        );
                        if (!member) return null;
                        const isSelfRequest = memberId === active.selfId;
                        return (
                          <li key={memberId} className="live-rooms-request">
                            <span className="live-rooms-request-name">
                              {member.label}
                              {isSelfRequest && (
                                <span className="live-rooms-badge">
                                  {t("나", "You")}
                                </span>
                              )}
                            </span>
                            <div className="live-rooms-request-actions">
                              {isHost ? (
                                <>
                                  <button
                                    type="button"
                                    className="live-rooms-btn live-rooms-btn--small live-rooms-btn--primary"
                                    data-testid={`room-grant-${memberId}`}
                                    aria-label={t(
                                      `${member.label}에게 제어 승인`,
                                      `Grant control to ${member.label}`,
                                    )}
                                    onClick={() =>
                                      void onControl({
                                        action: "grant-control",
                                        memberId,
                                      })
                                    }
                                    disabled={busy}
                                  >
                                    {t("승인", "Grant")}
                                  </button>
                                  <button
                                    type="button"
                                    className="live-rooms-btn live-rooms-btn--small"
                                    data-testid={`room-deny-${memberId}`}
                                    aria-label={t(
                                      `${member.label}의 제어 요청 거부`,
                                      `Deny control request from ${member.label}`,
                                    )}
                                    onClick={() =>
                                      void onControl({
                                        action: "deny-control",
                                        memberId,
                                      })
                                    }
                                    disabled={busy}
                                  >
                                    {t("거부", "Deny")}
                                  </button>
                                </>
                              ) : isSelfRequest && !isController ? (
                                <>
                                  <span className="live-rooms-badge">
                                    {t("대기 중", "Pending")}
                                  </span>
                                  <button
                                    type="button"
                                    className="live-rooms-btn live-rooms-btn--small"
                                    data-testid="room-control-cancel"
                                    onClick={() =>
                                      void onControl({
                                        action: "cancel-control",
                                      })
                                    }
                                    disabled={busy}
                                  >
                                    {t("요청 취소", "Cancel request")}
                                  </button>
                                </>
                              ) : (
                                <span className="live-rooms-badge">
                                  {t("대기 중", "Pending")}
                                </span>
                              )}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}

                <div className="live-rooms-board-wrap">
                  <button
                    type="button"
                    className="live-rooms-board"
                    data-testid="room-pointer"
                    aria-label={
                      isController
                        ? t(
                            `공유 발표 보드. 누르거나 화살표 키로 이 보드 위에만 포인터를 놓습니다. 현재 위치 ${active.pointer ? `${active.pointer.x}%, ${active.pointer.y}%` : "없음"}.`,
                            `Shared presentation board. Click or use arrow keys to place the pointer on this board only. Current point ${active.pointer ? `${active.pointer.x}%, ${active.pointer.y}%` : "none"}.`,
                          )
                        : t(
                            `공유 발표 보드 보기 전용. 현재 컨트롤러만 포인터를 놓을 수 있습니다. 현재 위치 ${active.pointer ? `${active.pointer.x}%, ${active.pointer.y}%` : "없음"}.`,
                            `Shared presentation board, view only. Only the current controller can place the pointer. Current point ${active.pointer ? `${active.pointer.x}%, ${active.pointer.y}%` : "none"}.`,
                          )
                    }
                    onClick={onBoardClick}
                    onKeyDown={onBoardKeyDown}
                    disabled={!isController || busy}
                  >
                    {active.pointer && (
                      <span
                        className="live-rooms-board-dot"
                        style={{
                          left: `${active.pointer.x}%`,
                          top: `${active.pointer.y}%`,
                        }}
                        aria-hidden="true"
                      />
                    )}
                  </button>
                  <p className="live-rooms-hint live-rooms-board-readout">
                    {active.pointer
                      ? t(
                          `공유 보드 포인터: 가로 ${active.pointer.x}%, 세로 ${active.pointer.y}% (이 보드 안에서만 표시)`,
                          `Shared board pointer: ${active.pointer.x}% across, ${active.pointer.y}% down (this board only)`,
                        )
                      : t(
                          "공유 보드에 표시된 포인터가 없습니다.",
                          "No pointer has been placed on the shared board.",
                        )}
                  </p>
                </div>
              </div>

              <div className="live-rooms-columns">
                <div className="live-rooms-members-wrap">
                  <h4 id={membersLabelId}>{t("멤버", "Members")}</h4>
                  <ul
                    className="live-rooms-members"
                    aria-labelledby={membersLabelId}
                  >
                    {active.members.map((member) => {
                      const memberIsHost = member.id === active.hostId;
                      const isSelf = member.id === active.selfId;
                      return (
                        <li key={member.id} className="live-rooms-member">
                          <div className="live-rooms-member-info">
                            <span className="live-rooms-member-name">
                              {member.label}
                            </span>
                            <span className="live-rooms-meta">
                              {memberIsHost && (
                                <span className="live-rooms-badge">
                                  {t("호스트", "Host")}
                                </span>
                              )}
                              {isSelf && (
                                <span className="live-rooms-badge">
                                  {t("나", "You")}
                                </span>
                              )}
                              <span>
                                {memberIsHost || member.canChat
                                  ? t("채팅 허용", "Chat on")
                                  : t("채팅 꺼짐", "Chat off")}
                              </span>
                            </span>
                          </div>
                          {isHost && !memberIsHost && (
                            <div className="live-rooms-member-actions">
                              <button
                                type="button"
                                className="live-rooms-btn live-rooms-btn--small"
                                data-testid={`room-permission-${member.id}`}
                                aria-pressed={member.canChat}
                                aria-label={
                                  member.canChat
                                    ? t(
                                        `${member.label} 채팅 끄기`,
                                        `Disable chat for ${member.label}`,
                                      )
                                    : t(
                                        `${member.label} 채팅 허용`,
                                        `Allow chat for ${member.label}`,
                                      )
                                }
                                onClick={() =>
                                  void onPermission(member.id, !member.canChat)
                                }
                                disabled={busy}
                              >
                                {member.canChat
                                  ? t("채팅 끄기", "Disable chat")
                                  : t("채팅 허용", "Allow chat")}
                              </button>
                              <button
                                type="button"
                                className="live-rooms-btn live-rooms-btn--small live-rooms-btn--danger"
                                data-testid={`room-remove-${member.id}`}
                                aria-label={t(
                                  `${member.label} 내보내기`,
                                  `Remove ${member.label}`,
                                )}
                                onClick={() => void onRemove(member.id)}
                                disabled={busy}
                              >
                                {t("내보내기", "Remove")}
                              </button>
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </div>

                <div className="live-rooms-chat">
                  <h4 id={chatLabelId}>{t("채팅", "Chat")}</h4>
                  <div
                    className="live-rooms-messages"
                    ref={messagesRef}
                    role="log"
                    aria-live="polite"
                    aria-labelledby={chatLabelId}
                  >
                    {active.messages.length === 0 ? (
                      <p className="live-rooms-hint">
                        {t("아직 메시지가 없습니다.", "No messages yet.")}
                      </p>
                    ) : (
                      <ul className="live-rooms-message-list">
                        {active.messages.map((message) => {
                          const author = active.members.find(
                            (member) => member.id === message.memberId,
                          );
                          const clock = formatClock(message.at, ko);
                          return (
                            <li key={message.id} className="live-rooms-message">
                              <div className="live-rooms-message-head">
                                <span className="live-rooms-message-author">
                                  {author
                                    ? author.label
                                    : t("알 수 없는 멤버", "Unknown member")}
                                </span>
                                {clock && (
                                  <span className="live-rooms-message-time">
                                    {clock}
                                  </span>
                                )}
                              </div>
                              <p className="live-rooms-message-text">
                                {message.text}
                              </p>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                  {!canChat && (
                    <p className="live-rooms-hint">
                      {t(
                        "호스트가 채팅을 허용하면 메시지를 보낼 수 있습니다.",
                        "You can send messages once the host allows chat.",
                      )}
                    </p>
                  )}
                  <form
                    className="live-rooms-form live-rooms-chat-form"
                    onSubmit={onChat}
                  >
                    <label className="live-rooms-sr" htmlFor={chatTextId}>
                      {t("메시지", "Message")}
                    </label>
                    <input
                      id={chatTextId}
                      className="live-rooms-input"
                      data-testid="room-text"
                      type="text"
                      value={text}
                      maxLength={TEXT_MAX}
                      placeholder={
                        canChat
                          ? t("메시지 (최대 500자)", "Message (up to 500 characters)")
                          : t("채팅이 꺼져 있습니다", "Chat is disabled")
                      }
                      autoComplete="off"
                      onChange={(event) => setText(event.target.value)}
                      disabled={busy || !canChat}
                    />
                    <button
                      type="submit"
                      className="live-rooms-btn live-rooms-btn--primary"
                      data-testid="room-send"
                      disabled={busy || !canChat || text.trim().length === 0}
                    >
                      {t("보내기", "Send")}
                    </button>
                  </form>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
