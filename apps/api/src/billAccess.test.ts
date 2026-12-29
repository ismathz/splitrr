import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { applyMigrations } from "@splitbot/db";

import {
  authorizeBillCreator,
  authorizeBillParticipant,
  viewerIsBillCreator,
  viewerIsPartOfBill,
} from "./billAccess";

function seedBill(db: Database) {
  db.query(
    `INSERT INTO groups (telegram_chat_id, title) VALUES ('-1001', 'Roommates')`,
  ).run();
  const groupId = (db.query(`SELECT id FROM groups`).get() as { id: number }).id;
  db.query(
    `INSERT INTO users (telegram_user_id, first_name) VALUES ('101', 'Ada')`,
  ).run();
  db.query(
    `INSERT INTO users (telegram_user_id, first_name) VALUES ('202', 'Bob')`,
  ).run();
  db.query(
    `INSERT INTO users (telegram_user_id, first_name) VALUES ('303', 'Cara')`,
  ).run();
  db.query(
    `INSERT INTO users (telegram_user_id, first_name) VALUES ('404', 'Drew')`,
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
     ) VALUES ('bill-1', ?1, 'Dinner', 'pending', ?2, ?3, '2026-11-01', 'USD')`,
  ).run(groupId, adaId, bobId);
  db.query(
    `INSERT INTO bill_session_members (id, bill_session_id, member_name)
     VALUES ('m1', 'bill-1', 'Ada'), ('m2', 'bill-1', 'Cara')`,
  ).run();
  return { groupId, adaId, bobId };
}

describe("bill access", () => {
  it("treats creator, payer, and listed members as part of the bill", () => {
    const db = new Database(":memory:", { create: true, strict: true });
    applyMigrations(db);
    seedBill(db);

    expect(viewerIsPartOfBill(db, "bill-1", { id: 101, first_name: "Ada" })).toBe(
      true,
    );
    expect(viewerIsPartOfBill(db, "bill-1", { id: 202, first_name: "Bob" })).toBe(
      true,
    );
    expect(
      viewerIsPartOfBill(db, "bill-1", { id: 303, first_name: "Cara" }),
    ).toBe(true);
    expect(
      viewerIsPartOfBill(db, "bill-1", { id: 404, first_name: "Drew" }),
    ).toBe(false);
  });

  it("lets only the creator mutate the bill", () => {
    const db = new Database(":memory:", { create: true, strict: true });
    applyMigrations(db);
    seedBill(db);

    expect(
      viewerIsBillCreator(db, "bill-1", { id: 101, first_name: "Ada" }),
    ).toBe(true);
    expect(
      viewerIsBillCreator(db, "bill-1", { id: 202, first_name: "Bob" }),
    ).toBe(false);

    const memberDenied = authorizeBillCreator({
      db,
      billId: "bill-1",
      viewer: { id: 202, first_name: "Bob" },
      authMode: "init_data",
    });
    expect(memberDenied).toEqual({
      ok: false,
      status: 403,
      error: "Only the bill creator can change this bill",
    });

    const outsiderDenied = authorizeBillParticipant({
      db,
      billId: "bill-1",
      viewer: { id: 404, first_name: "Drew" },
      authMode: "init_data",
    });
    expect(outsiderDenied).toEqual({
      ok: false,
      status: 403,
      error: "forbidden",
    });

    expect(
      authorizeBillCreator({
        db,
        billId: "missing",
        viewer: { id: 101, first_name: "Ada" },
        authMode: "init_data",
      }),
    ).toEqual({ ok: false, status: 404, error: "Bill not found" });
  });
});
