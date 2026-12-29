import {
  SYNTHETIC_FILE_COUNT, SYNTHETIC_FILE_LIMIT, transferBlock, transferPolicyBlocked, transferRowBlock, validTransferFile,
  type TransferAccess, type TransferBlock, type TransferFile,
} from "./transfer-eligibility.ts";
import { TransferStage, type SyntheticRead } from "./transfer-stage.ts";
import { TransferAttemptAudit, type TransferAuditSummary } from "./transfer-audit.ts";

export type TransferState = "ready" | "pending" | "receiving" | "complete" | "failed" | "cancelled";
export type TransferRow = TransferFile & Readonly<{
  id: number; state: TransferState; bytes: number;
}>;
export type TransferApproval = "start" | "retry";
type TransferAudit = Readonly<{
  event: "approved" | "retryApproved" | "complete" | "failed" | "cancelled" | "revoked";
  count: number;
}>;

export type SyntheticTransport = (id: number, route: TransferAccess["route"], ...args: Parameters<SyntheticRead>) =>
  ReturnType<SyntheticRead>;

export class TransferQueueModel {
  #rows: readonly TransferRow[];
  #access: TransferAccess;
  #stage = new TransferStage();
  #destroyed = false;
  #active?: AbortController;
  #attemptAudit?: TransferAttemptAudit;
  #summaries: TransferAuditSummary[] = [];
  #listeners = new Set<() => void>();
  #audit: TransferAudit[] = [];
  #read: SyntheticTransport;

  constructor(files: readonly TransferFile[], access: TransferAccess, read: SyntheticTransport) {
    if (files.length > SYNTHETIC_FILE_COUNT || !files.every(validTransferFile)
      || files.reduce((sum, file) => sum + file.size, 0) > SYNTHETIC_FILE_LIMIT) throw new Error("invalid selection");
    this.#rows = Object.freeze(files.map((file, id) => Object.freeze({
      origin: file.origin, path: Object.freeze([...file.path]), size: file.size,
      id, state: "ready" as const, bytes: 0,
    })));
    this.#access = this.#copyAccess(access);
    this.#read = read;
  }

  snapshot = () => this.#rows;

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };

  access = () => this.#access;

  audit(): readonly TransferAudit[] {
    return this.#audit.slice();
  }

  auditSummaries(): readonly TransferAuditSummary[] {
    return Object.freeze(this.#summaries.slice());
  }

  hasComplete(id: number): boolean {
    return this.#stage.has(id);
  }

  setAccess(access: TransferAccess): void {
    const before = this.#access;
    this.#access = this.#copyAccess(access);
    const revokeAll = before.route !== access.route || before.direction !== access.direction
      || transferPolicyBlocked(this.#access);
    this.#stop("revoked", (row) => revokeAll || transferRowBlock(row, this.#access) !== null);
  }

  move(id: number, step: -1 | 1): void {
    if (this.#active) return;
    const from = this.#rows.findIndex((row) => row.id === id);
    const to = from + step;
    if (from < 0 || !this.#rows[to]) return;
    const next = [...this.#rows];
    [next[from], next[to]] = [next[to], next[from]];
    this.#publish(next);
  }

  block(ids: readonly number[], approval: TransferApproval): TransferBlock | null {
    const scope = this.#scope(ids, approval);
    return scope ? transferBlock(scope, this.#access) : "invalid";
  }

  async approve(ids: readonly number[], approval: TransferApproval): Promise<boolean> {
    if (this.#active) return false;
    const scope = this.#scope(ids, approval);
    if (!scope || transferBlock(scope, this.#access)) return false;

    this.#active = new AbortController();
    const selected = new Set(scope.map(({ id }) => id));
    const route = this.#access.route;
    const decision = approval === "retry" ? "retryApproved" : "approved";
    const attemptAudit = new TransferAttemptAudit(decision, selected.size, scope.reduce((sum, row) => sum + row.size, 0));
    this.#attemptAudit = attemptAudit;
    this.#record(decision, selected.size);
    try {
      this.#publish(this.#rows.map((row) => selected.has(row.id)
        ? this.#change(row, "pending") : row));
      for (const { id, size } of scope) {
        if (!this.#rows.some((row) => row.id === id && row.state === "pending")) continue;
        if (this.#active.signal.aborted) this.#active = new AbortController();
        const active = this.#active;
        let staged = 0;
        this.#update(id, "receiving");
        try {
          await this.#stage.receive(id, size, (offset, length, signal) => this.#read(id, route, offset, length, signal),
            active.signal, (bytes) => {
              staged = bytes;
              this.#update(id, "receiving", bytes);
            });
        } catch {
          if (active.signal.aborted) continue;
          attemptAudit.record("failed", staged);
          this.#record("failed", 1);
          this.#update(id, "failed");
          continue;
        }
        if (active.signal.aborted) continue;
        attemptAudit.record("complete", size);
        this.#record("complete", 1);
        this.#update(id, "complete", size);
      }
    } catch (error) {
      this.#stop("cancelled");
      throw error;
    } finally {
      if (this.#summaries.length === 256) this.#summaries.shift();
      this.#summaries.push(attemptAudit.summary());
      this.#attemptAudit = undefined;
      this.#active = undefined;
      this.#publish([...this.#rows]);
    }
    return true;
  }

  cancel(): void {
    if (this.#active) this.#stop("cancelled");
  }

  // Batch disposal is terminal. Ordinary cancellation preserves completed files.
  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#stop("cancelled");
    this.#stage.clearCompleted();
    this.#publish([]);
    this.#listeners.clear();
  }

  isBusy(): boolean {
    return this.#active !== undefined;
  }

  #scope(ids: readonly number[], approval: TransferApproval): readonly TransferRow[] | null {
    if (this.#destroyed) return null;
    const selected = new Set(ids);
    const state = approval === "start" ? "ready" : "failed";
    const rows = this.#rows.filter((row) => row.state === state && selected.has(row.id));
    return rows.length === ids.length ? rows : null;
  }

  #stop(event: "cancelled" | "revoked", affects: (row: TransferRow) => boolean = () => true): void {
    const active = this.#active;
    let abort = false;
    let count = 0;
    const next = this.#rows.map((row) => {
      if (!active || (row.state !== "pending" && row.state !== "receiving") || !affects(row)) return row;
      abort ||= row.state === "receiving";
      if (this.#stage.has(row.id)) {
        this.#attemptAudit?.record("complete", row.size);
        this.#record("complete", 1);
        return this.#change(row, "complete", row.size);
      }
      count += 1;
      this.#attemptAudit?.record(event, row.bytes);
      return this.#change(row, event === "revoked" ? "failed" : "cancelled");
    });
    if (count) this.#record(event, count);
    if (!this.#destroyed) this.#rows = Object.freeze(next);
    if (abort) active?.abort();
    if (!this.#destroyed) this.#publish([...this.#rows]);
  }

  #copyAccess(access: TransferAccess): TransferAccess {
    return Object.freeze({ ...access, negotiated: Object.freeze({ ...access.negotiated }) });
  }

  #change(row: TransferRow, state: TransferState, bytes = 0): TransferRow {
    return Object.freeze({ ...row, state, bytes });
  }

  #update(id: number, state: TransferState, bytes = 0): void {
    this.#publish(this.#rows.map((row) => row.id === id ? this.#change(row, state, bytes) : row));
  }

  #publish(rows: TransferRow[]): void {
    this.#rows = Object.freeze(rows);
    for (const listener of this.#listeners) listener();
  }

  #record(event: TransferAudit["event"], count: number): void {
    if (this.#audit.length === 256) this.#audit.shift();
    this.#audit.push(Object.freeze({ event, count }));
  }
}
