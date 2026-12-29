import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { applyMigrations } from "@splitbot/db";

import { markPayerSharePaid } from "./payerPayment";

function seed(db: Database) {
  db.query(
    `INSERT INTO groups (telegram_chat_id, title) VALUES ('-1001', 'G')`,
  ).run();
  const groupId = (db.query(`SELECT id FROM groups`).get() as { id: number }).id;
  db.query(
    `INSERT INTO users (telegram_user_id, first_name) VALUES ('101', 'Ada')`,
  ).run();
  db.query(
    `INSERT INTO users (telegram_user_id, first_name) VALUES ('202', 'Bob')`,
  ).run();
  const adaId = (
    db.query(`SELECT id FROM users WHERE telegram_user_id = '101'`).get() as {
      id: number;
    }
  ).id;
  const bobId = (
    db.query(`SELECT id FROM users WHERE telegram_user_id = '202'`).get() as {
      id: number;
    }
  ).id;
  db.query(
    `INSERT INTO bill_sessions (
       id, group_id, title, status, created_by_user_id, paid_by_user_id,
       bill_date, currency
     ) VALUES ('bill-1', ?1, 'Dinner', 'pending', ?2, ?2, '2026-11-01', 'USD')`,
  ).run(groupId, adaId);
  db.query(
    `INSERT INTO bill_session_members (id, bill_session_id, member_name)
     VALUES ('m1', 'bill-1', 'Ada'), ('m2', 'bill-1', 'Bob')`,
  ).run();
  return { adaId, bobId };
}

function paidMap(db: Database): Record<string, boolean> {
  const rows = db
    .query(
      `SELECT member_name, paid FROM bill_member_payment_status
       WHERE bill_session_id = 'bill-1'`,
    )
    .all() as Array<{ member_name: string; paid: number }>;
  const out: Record<string, boolean> = {};
  for (const row of rows) out[row.member_name] = row.paid === 1;
  return out;
}

describe("markPayerSharePaid", () => {
  it("marks the payer paid on create", () => {
    const db = new Database(":memory:", { create: true, strict: true });
    applyMigrations(db);
    seed(db);

    markPayerSharePaid(db, "bill-1", "Ada");
    expect(paidMap(db).Ada).toBe(true);
    expect(paidMap(db).Bob).toBeUndefined();
  });

  it("marks the checklist name when it matches the payer first name", () => {
    const db = new Database(":memory:", { create: true, strict: true });
    applyMigrations(db);
    seed(db);
    db.query(
      `UPDATE users SET first_name = 'Ada', last_name = 'Lovelace'
       WHERE telegram_user_id = '101'`,
    ).run();
    db.query(
      `UPDATE bill_session_members SET member_name = 'Ada'
       WHERE id = 'm1'`,
    ).run();

    markPayerSharePaid(db, "bill-1");
    expect(paidMap(db).Ada).toBe(true);
  });

  it("marks the new payer paid without unmarking the previous payer", () => {
    const db = new Database(":memory:", { create: true, strict: true });
    applyMigrations(db);
    const { bobId } = seed(db);

    markPayerSharePaid(db, "bill-1", "Ada");
    db.query(
      `INSERT INTO bill_member_payment_status (id, bill_session_id, member_name, paid)
       VALUES ('p-bob', 'bill-1', 'Bob', 1)`,
    ).run();
    db.query(
      `UPDATE bill_sessions SET paid_by_user_id = ?1 WHERE id = 'bill-1'`,
    ).run(bobId);

    markPayerSharePaid(db, "bill-1", "Bob");
    expect(paidMap(db)).toEqual({ Ada: true, Bob: true });
  });
});
