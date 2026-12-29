import type { Database } from "bun:sqlite";

import {
  viewerInternalUserId,
  viewerIsPartOfBill,
  type BillAuthMode,
  type BillViewer,
} from "./billAccess";

export type GroupHistoryRow = {
  id: string;
  title: string;
  status: string;
  currency: string;
  bill_date: string;
  place: string | null;
  created_at: string;
};

/**
 * Group bills the viewer is part of (creator, payer, or listed participant).
 * Optional `createdByUserId` still narrows to one creator after that filter.
 * Dev bypass with no viewer returns the whole group so local work still loads.
 */
export function listVisibleGroupHistory(
  db: Database,
  input: {
    groupId: number;
    viewer: BillViewer;
    authMode: BillAuthMode;
    createdByTelegramId?: number | null;
    createdByRequested?: boolean;
  },
): GroupHistoryRow[] {
  const rows = db
    .query(
      `SELECT id, title, status, currency, bill_date, place, created_at
       FROM bill_sessions
       WHERE group_id = ?1
       ORDER BY created_at DESC`,
    )
    .all(input.groupId) as GroupHistoryRow[];

  const createdByInternal =
    input.createdByRequested === true
      ? viewerInternalUserId(
          db,
          input.createdByTelegramId != null &&
            Number.isFinite(input.createdByTelegramId)
            ? { id: input.createdByTelegramId }
            : null,
        )
      : null;

  const visible = rows.filter((row) => {
    if (input.authMode !== "dev_bypass" || input.viewer) {
      if (!viewerIsPartOfBill(db, row.id, input.viewer)) return false;
    }
    if (input.createdByRequested) {
      if (createdByInternal == null) return false;
      const session = db
        .query("SELECT created_by_user_id FROM bill_sessions WHERE id = ?1")
        .get(row.id) as { created_by_user_id: number | null } | null;
      if (session?.created_by_user_id !== createdByInternal) return false;
    }
    return true;
  });

  return visible.slice(0, 100);
}
