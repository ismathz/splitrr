import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";

import { statusFromPaymentChecklist } from "./billStatus";

function displayNameForInternalUserId(
  db: Database,
  userId: number,
): string {
  const row = db
    .query(
      `SELECT username, first_name, last_name, telegram_user_id
       FROM users WHERE id = ?1`,
    )
    .get(userId) as {
    username: string | null;
    first_name: string | null;
    last_name: string | null;
    telegram_user_id: string;
  } | null;
  if (!row) return "Someone";
  const first = row.first_name?.trim() ?? "";
  const last = row.last_name?.trim() ?? "";
  const full = `${first} ${last}`.trim();
  if (full) return full;
  const username = row.username?.trim();
  if (username) return username;
  if (row.telegram_user_id.startsWith("name:")) {
    return row.telegram_user_id.slice("name:".length);
  }
  return row.telegram_user_id;
}

function billMemberNames(db: Database, billId: string): string[] {
  const fromSession = (
    db
      .query(
        `SELECT member_name FROM bill_session_members
         WHERE bill_session_id = ?1
         ORDER BY created_at ASC`,
      )
      .all(billId) as Array<{ member_name: string }>
  )
    .map((row) => row.member_name.trim())
    .filter(Boolean);
  if (fromSession.length > 0) return fromSession;

  return (
    db
      .query(
        `SELECT DISTINCT COALESCE(
           NULLIF(trim(u.first_name), ''),
           NULLIF(trim(u.username), ''),
           u.telegram_user_id
         ) AS display_name
         FROM bill_items i
         JOIN item_assignments a ON a.bill_item_id = i.id
         JOIN users u ON u.id = a.user_id
         WHERE i.bill_session_id = ?1`,
      )
      .all(billId) as Array<{ display_name: string | null }>
  )
    .map((row) => row.display_name?.trim() ?? "")
    .filter(Boolean);
}

function payerNameKeys(db: Database, userId: number | null): Set<string> {
  const keys = new Set<string>();
  if (userId == null) return keys;
  const row = db
    .query(
      `SELECT username, first_name, last_name, telegram_user_id
       FROM users WHERE id = ?1`,
    )
    .get(userId) as {
    username: string | null;
    first_name: string | null;
    last_name: string | null;
    telegram_user_id: string;
  } | null;
  if (!row) return keys;
  const first = row.first_name?.trim() ?? "";
  const last = row.last_name?.trim() ?? "";
  const full = `${first} ${last}`.trim();
  const uname = row.username?.trim() ?? "";
  for (const raw of [full, first, uname, displayNameForInternalUserId(db, userId)]) {
    const key = raw.trim().toLowerCase().replace(/^@/, "");
    if (key) keys.add(key);
  }
  if (row.telegram_user_id.startsWith("name:")) {
    keys.add(row.telegram_user_id.slice("name:".length).toLowerCase());
  }
  return keys;
}

function namesToMarkPaid(
  db: Database,
  billId: string,
  preferredName: string | null,
): string[] {
  const session = db
    .query(
      `SELECT created_by_user_id, paid_by_user_id
       FROM bill_sessions WHERE id = ?1`,
    )
    .get(billId) as {
    created_by_user_id: number | null;
    paid_by_user_id: number | null;
  } | null;
  if (!session) return [];

  const payerId = session.paid_by_user_id ?? session.created_by_user_id;
  const display =
    preferredName?.trim() ||
    (payerId != null ? displayNameForInternalUserId(db, payerId) : "");
  const wanted = new Set(payerNameKeys(db, payerId));
  if (display.trim()) wanted.add(display.trim().toLowerCase());
  const names = new Set<string>();
  if (display.trim()) names.add(display.trim());

  for (const member of billMemberNames(db, billId)) {
    if (wanted.has(member.toLowerCase())) names.add(member);
  }
  return [...names];
}

function markNamePaid(db: Database, billId: string, name: string): void {
  const existing = db
    .query(
      `SELECT id, paid FROM bill_member_payment_status
       WHERE bill_session_id = ?1 AND lower(trim(member_name)) = lower(?2)`,
    )
    .get(billId, name) as { id: string; paid: number } | null;
  if (existing) {
    if (existing.paid !== 1) {
      db.query(
        `UPDATE bill_member_payment_status
         SET paid = 1, updated_at = datetime('now')
         WHERE id = ?1`,
      ).run(existing.id);
    }
    return;
  }
  db.query(
    `INSERT INTO bill_member_payment_status (id, bill_session_id, member_name, paid)
     VALUES (?1, ?2, ?3, 1)
     ON CONFLICT(bill_session_id, member_name) DO UPDATE SET
       paid = 1,
       updated_at = datetime('now')`,
  ).run(randomUUID(), billId, name);
}

function recomputeBillStatusFromChecklist(db: Database, billId: string): string | null {
  const members = billMemberNames(db, billId);
  const paymentRows = db
    .query(
      `SELECT member_name, paid FROM bill_member_payment_status
       WHERE bill_session_id = ?1`,
    )
    .all(billId) as Array<{ member_name: string; paid: number }>;
  const paidByName = new Map<string, boolean>();
  for (const row of paymentRows) {
    const name = row.member_name.trim();
    if (!name) continue;
    paidByName.set(name, row.paid === 1);
  }
  const current = db
    .query("SELECT status FROM bill_sessions WHERE id = ?1")
    .get(billId) as { status: string } | null;
  if (!current) return null;
  const nextStatus = statusFromPaymentChecklist({
    memberNames: members,
    paidByName,
    currentStatus: current.status,
  });
  if (nextStatus !== current.status) {
    db.query(
      `UPDATE bill_sessions SET status = ?2, updated_at = datetime('now') WHERE id = ?1`,
    ).run(billId, nextStatus);
  }
  return nextStatus;
}

/**
 * Mark the current payer's share paid. Never unmarks anyone — including a
 * previous payer who already checked themselves off.
 */
export function markPayerSharePaid(
  db: Database,
  billId: string,
  preferredName?: string | null,
): { marked: string[]; status: string | null } {
  const names = namesToMarkPaid(db, billId, preferredName ?? null);
  for (const name of names) {
    markNamePaid(db, billId, name);
  }
  const status = recomputeBillStatusFromChecklist(db, billId);
  return { marked: names, status };
}
