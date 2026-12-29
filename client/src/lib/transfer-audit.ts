export type TransferAuditTotals = Readonly<{ count: number; bytes: number }>;
export type TransferTerminal = "complete" | "failed" | "cancelled" | "revoked";
export type TransferAuditSummary = Readonly<{
  decision: "approved" | "retryApproved";
  approved: TransferAuditTotals;
} & Record<TransferTerminal, TransferAuditTotals>>;

export class TransferAttemptAudit {
  #totals = {
    complete: { count: 0, bytes: 0 },
    failed: { count: 0, bytes: 0 },
    cancelled: { count: 0, bytes: 0 },
    revoked: { count: 0, bytes: 0 },
  };

  #decision: TransferAuditSummary["decision"];
  #approved: TransferAuditTotals;

  constructor(decision: TransferAuditSummary["decision"], count: number, bytes: number) {
    this.#decision = decision;
    this.#approved = Object.freeze({ count, bytes });
  }

  record(outcome: TransferTerminal, bytes: number): void {
    this.#totals[outcome].count++;
    this.#totals[outcome].bytes += bytes;
  }

  summary(): TransferAuditSummary {
    return Object.freeze({
      decision: this.#decision,
      approved: this.#approved,
      complete: Object.freeze({ ...this.#totals.complete }),
      failed: Object.freeze({ ...this.#totals.failed }),
      cancelled: Object.freeze({ ...this.#totals.cancelled }),
      revoked: Object.freeze({ ...this.#totals.revoked }),
    });
  }
}
