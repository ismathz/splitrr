import type { Database } from "bun:sqlite";
import type { TelegramWebAppUser } from "@splitbot/shared";

export type BillAuthMode = "init_data" | "dev_bypass" | "cron";

export type BillViewer = Pick<
  TelegramWebAppUser,
  "id" | "first_name" | "last_name" | "username"
> | null;

export type BillAccessRow = {
  id: string;
  group_id: number;
  created_by_user_id: number | null;
  paid_by_user_id: number | null;
};

export type BillAccessResult =
  | { ok: true }
  | { ok: false; status: 403 | 404; error: string };

function normalizeName(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase().replace(/^@/, "");
}

/** Display-name keys the viewer might appear as on a bill checklist. */
export function viewerNameKeys(viewer: BillViewer): string[] {
  if (!viewer) return [];
  const keys = new Set<string>();
  const first = viewer.first_name?.trim() ?? "";
  const last = viewer.last_name?.trim() ?? "";
  const full = `${first} ${last}`.trim();
  const uname = viewer.username?.trim() ?? "";
  for (const raw of [full, first, uname, uname ? `@${uname.replace(/^@/, "")}` : ""]) {
    const key = normalizeName(raw);
    if (key) keys.add(key);
  }
  keys.add(String(viewer.id));
  return [...keys];
}

export function loadBillAccessRow(
  db: Database,
  billId: string,
): BillAccessRow | null {
  return (
    (db
      .query(
        `SELECT id, group_id, created_by_user_id, paid_by_user_id
         FROM bill_sessions WHERE id = ?1`,
      )
      .get(billId) as BillAccessRow | null) ?? null
  );
}

function userRowForInternalId(
  db: Database,
  userId: number | null,
): {
  id: number;
  telegram_user_id: string;
  first_name: string | null;
  last_name: string | null;
  username: string | null;
} | null {
  if (userId == null) return null;
  return (
    (db
      .query(
        `SELECT id, telegram_user_id, first_name, last_name, username
         FROM users WHERE id = ?1`,
      )
      .get(userId) as {
      id: number;
      telegram_user_id: string;
      first_name: string | null;
      last_name: string | null;
      username: string | null;
    } | null) ?? null
  );
}

export function viewerInternalUserId(
  db: Database,
  viewer: BillViewer,
): number | null {
  if (!viewer || !Number.isFinite(viewer.id)) return null;
  const row = db
    .query("SELECT id FROM users WHERE telegram_user_id = ?1")
    .get(String(viewer.id)) as { id: number } | null;
  return row?.id ?? null;
}

function authMatchesStoredUser(
  db: Database,
  viewer: BillViewer,
  internalUserId: number | null,
): boolean {
  if (!viewer || internalUserId == null) return false;
  const stored = userRowForInternalId(db, internalUserId);
  if (!stored) return false;
  if (stored.telegram_user_id === String(viewer.id)) return true;
  if (!stored.telegram_user_id.startsWith("name:")) return false;
  const synthetic = normalizeName(
    stored.telegram_user_id.slice("name:".length),
  );
  return viewerNameKeys(viewer).includes(synthetic);
}

function memberNameMatchesViewer(memberName: string, viewer: BillViewer): boolean {
  const key = normalizeName(memberName);
  if (!key) return false;
  return viewerNameKeys(viewer).includes(key);
}

function loadBillParticipantNames(db: Database, billId: string): string[] {
  const members = (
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
  if (members.length > 0) return members;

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

function rosterNameKeysForViewer(
  db: Database,
  groupId: number,
  viewer: BillViewer,
): string[] {
  if (!viewer) return [];
  const rows = db
    .query(
      `SELECT u.telegram_user_id AS telegram_user_id,
              u.username AS username,
              u.first_name AS first_name,
              u.last_name AS last_name
       FROM group_members gm
       JOIN users u ON u.id = gm.user_id
       WHERE gm.group_id = ?1`,
    )
    .all(groupId) as Array<{
    telegram_user_id: string;
    username: string | null;
    first_name: string | null;
    last_name: string | null;
  }>;
  const keys = new Set<string>();
  for (const row of rows) {
    if (row.telegram_user_id !== String(viewer.id)) continue;
    const first = row.first_name?.trim() ?? "";
    const last = row.last_name?.trim() ?? "";
    const full = `${first} ${last}`.trim();
    const uname = row.username?.trim() ?? "";
    for (const raw of [full, first, uname]) {
      const key = normalizeName(raw);
      if (key) keys.add(key);
    }
  }
  return [...keys];
}

/**
 * Part of a bill = creator, payer, or a listed member/participant.
 * Name matching covers checklist names that are display names rather than ids.
 */
export function viewerIsPartOfBill(
  db: Database,
  billId: string,
  viewer: BillViewer,
): boolean {
  if (!viewer) return false;
  const bill = loadBillAccessRow(db, billId);
  if (!bill) return false;

  const viewerId = viewerInternalUserId(db, viewer);
  if (
    viewerId != null &&
    (bill.created_by_user_id === viewerId || bill.paid_by_user_id === viewerId)
  ) {
    return true;
  }
  if (authMatchesStoredUser(db, viewer, bill.created_by_user_id)) return true;
  if (authMatchesStoredUser(db, viewer, bill.paid_by_user_id)) return true;

  const names = loadBillParticipantNames(db, billId);
  const extraKeys = new Set(rosterNameKeysForViewer(db, bill.group_id, viewer));
  for (const name of names) {
    if (memberNameMatchesViewer(name, viewer)) return true;
    if (extraKeys.has(normalizeName(name))) return true;
  }
  return false;
}

export function viewerIsBillCreator(
  db: Database,
  billId: string,
  viewer: BillViewer,
): boolean {
  if (!viewer) return false;
  const bill = loadBillAccessRow(db, billId);
  if (!bill) return false;
  const viewerId = viewerInternalUserId(db, viewer);
  if (viewerId != null && bill.created_by_user_id === viewerId) return true;
  return authMatchesStoredUser(db, viewer, bill.created_by_user_id);
}

/**
 * Local `dev_bypass` has no Telegram user; keep those routes usable.
 * Production initData always carries a viewer.
 */
export function authorizeBillParticipant(input: {
  db: Database;
  billId: string;
  viewer: BillViewer;
  authMode: BillAuthMode;
}): BillAccessResult {
  const bill = loadBillAccessRow(input.db, input.billId);
  if (!bill) return { ok: false, status: 404, error: "Bill not found" };
  if (input.authMode === "dev_bypass") return { ok: true };
  if (!viewerIsPartOfBill(input.db, input.billId, input.viewer)) {
    return { ok: false, status: 403, error: "forbidden" };
  }
  return { ok: true };
}

export function authorizeBillCreator(input: {
  db: Database;
  billId: string;
  viewer: BillViewer;
  authMode: BillAuthMode;
}): BillAccessResult {
  const bill = loadBillAccessRow(input.db, input.billId);
  if (!bill) return { ok: false, status: 404, error: "Bill not found" };
  if (input.authMode === "dev_bypass") return { ok: true };
  if (!viewerIsBillCreator(input.db, input.billId, input.viewer)) {
    return {
      ok: false,
      status: 403,
      error: "Only the bill creator can change this bill",
    };
  }
  return { ok: true };
}
