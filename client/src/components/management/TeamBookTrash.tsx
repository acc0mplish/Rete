import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AddressBookTrash } from "./AddressBookTrash.tsx";
import {
  addressBookTrashReader, scopedAddressBookTrash, validAddressBookRestoreReceipt,
  type AddressBookRestore, type AddressBookTrashInventory, type AddressBookTrashSnapshot,
  type AddressBookRestoreCommand,
} from "../../../management/addressBookTrash.ts";
import { addressBookScopeKey } from "../../../management/addressBookAccess.ts";
import { invalidateTeamBooks } from "./teamBookInvalidation.ts";
import type { InventoryError, InventoryResult, ManagementSession } from "./contracts.ts";

type Props = {
  readonly inventory: AddressBookTrashInventory;
  readonly session: ManagementSession;
  readonly onAccessError: (error: InventoryError) => void;
  readonly now?: () => number;
};

const unavailableMessage = "주소록 휴지통을 확인하지 못했습니다. 다시 조회해 주세요.";

export function TeamBookTrash({ inventory, session, onAccessError, now }: Props) {
  const regionId = useId();
  const reader = useMemo(() => addressBookTrashReader(inventory), [inventory]);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [snapshot, setSnapshot] = useState<AddressBookTrashSnapshot | null>(null);
  const [message, setMessage] = useState("");
  const current = useRef<AddressBookTrashSnapshot | null>(null);
  const request = useRef<AbortController | null>(null);
  const denied = useRef<number | null>(null);

  const clearSnapshot = useCallback(() => {
    current.current = null;
    setSnapshot(null);
  }, []);

  useLayoutEffect(() => () => {
    request.current?.abort();
    request.current = null;
    current.current = null;
  }, []);

  const expected = useCallback(() => ({
    organizationId: session.organization.id,
    memberId: session.principal.id,
    scopeRevision: session.scopeRevision,
    siteIds: session.scope.sites.map(site => site.id),
  }), [session]);

  async function load() {
    if (!reader || request.current || (typeof document !== "undefined" && document.hidden)) return;
    const controller = new AbortController();
    request.current = controller;
    clearSnapshot();
    setMessage("");
    setBusy(true);
    let result: InventoryResult<AddressBookTrashSnapshot> | null;
    try {
      result = await reader.addressBookTrash({
        scopeRevision: session.scopeRevision, signal: controller.signal, admin: true,
      });
    } catch {
      result = null;
    }
    if (request.current !== controller) return;
    request.current = null;
    setBusy(false);
    if (controller.signal.aborted || (typeof document !== "undefined" && document.hidden)) return;
    if (!result) {
      setMessage(unavailableMessage);
      return;
    }
    if (!result.ok) {
      if (result.error.status === 401 || result.error.status === 403) {
        clearSnapshot();
        setMessage("");
        onAccessError(result.error);
        setOpen(false);
        return;
      }
      setMessage(unavailableMessage);
      return;
    }
    const checked = scopedAddressBookTrash(result.data, expected());
    if (!checked) {
      setMessage(unavailableMessage);
      return;
    }
    current.current = checked;
    setSnapshot(checked);
  }

  const readCurrent = useCallback(() => current.current, []);

  const invalidateScope = useCallback((scopeKey: string) => {
    const value = current.current;
    if (value && addressBookScopeKey(value.scope) === scopeKey) {
      current.current = null;
      setSnapshot(null);
      setMessage("현재 복구 권한과 목록을 다시 확인하세요.");
    }
    const status = denied.current;
    denied.current = null;
    if (status === 401) onAccessError({ status, code: "unauthenticated" });
    else if (status === 403) onAccessError({ status, code: "forbidden" });
  }, [onAccessError]);

  const restore: AddressBookRestore = useCallback(async (
    command: AddressBookRestoreCommand,
    context: Parameters<AddressBookRestore>[1],
  ) => {
    if (!reader) throw { status: 503 };
    denied.current = null;
    try {
      const receipt = await reader.restoreAddressBook(command, context);
      if (validAddressBookRestoreReceipt(command, receipt)) invalidateTeamBooks();
      return receipt;
    } catch (error) {
      const status = (error as { status?: number } | null)?.status;
      if (status === 401 || status === 403) denied.current = status;
      throw error;
    }
  }, [reader]);

  return <section className="rete-team-book-trash" aria-label="주소록 휴지통">
    <button type="button" className="rm-assignment-button" data-testid="address-book-trash-toggle"
      aria-expanded={open} aria-controls={regionId} disabled={!open && busy} onClick={() => {
        if (open) {
          request.current?.abort();
          request.current = null;
          clearSnapshot();
          setBusy(false);
          setMessage("");
          setOpen(false);
        } else {
          setOpen(true);
          void load();
        }
      }}>주소록 휴지통</button>
    <div id={regionId} hidden={!open}>
      {open && <div className="rete-team-book-trash-content">
        {busy && <p role="status">주소록 휴지통을 확인하는 중입니다.</p>}
        {message && <p role="alert">{message}</p>}
        {!busy && <button type="button" className="rm-assignment-button" onClick={() => void load()}>
          다시 조회
        </button>}
        {snapshot && <AddressBookTrash snapshot={snapshot} readCurrent={readCurrent}
          invalidateScope={invalidateScope} restore={restore} {...(now === undefined ? {} : { now })} />}
      </div>}
    </div>
  </section>;
}
