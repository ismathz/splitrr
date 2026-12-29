import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { applyMigrations } from "@splitbot/db";

import { listVisibleGroupHistory } from "./groupHistory";

describe("group bill history", () => {
  it("returns only bills the viewer is part of", () => {
    const db = new Database(":memory:", { create: true, strict: true });
    applyMigrations(db);

    db.query(
      `INSERT INTO groups (telegram_chat_id, title) VALUES ('-100999', 'Roommates')`,
    ).run();
    const groupId = (
      db.query(`SELECT id FROM groups`).get() as { id: number }
    ).id;

    db.query(
      `INSERT INTO users (telegram_user_id, first_name) VALUES ('101', 'Ada')`,
    ).run();
    db.query(
      `INSERT INTO users (telegram_user_id, first_name) VALUES ('202', 'Bob')`,
    ).run();
    db.query(
      `INSERT INTO users (telegram_user_id, first_name) VALUES ('303', 'Cara')`,
    ).run();
    const adaId = (
      db
        .query(`SELECT id FROM users WHERE telegram_user_id = '101'`)
        .get() as { id: number }
    ).id;
    const bobId = (
      db
        .query(`SELECT id FROM users WHERE telegram_user_id = '202'`)
        .get() as { id: number }
    ).id;

    db.query(
      `INSERT INTO bill_sessions (id, group_id, title, status, created_by_user_id, paid_by_user_id, bill_date, currency)
       VALUES ('bill-ada', ?1, 'Ada dinner', 'completed', ?2, ?2, '2026-11-01', 'USD')`,
    ).run(groupId, adaId);
    db.query(
      `INSERT INTO bill_sessions (id, group_id, title, status, created_by_user_id, paid_by_user_id, bill_date, currency)
       VALUES ('bill-bob', ?1, 'Bob brunch', 'pending', ?2, ?2, '2026-11-02', 'USD')`,
    ).run(groupId, bobId);
    db.query(
      `INSERT INTO bill_sessions (id, group_id, title, status, created_by_user_id, paid_by_user_id, bill_date, currency)
       VALUES ('bill-shared', ?1, 'Shared lunch', 'pending', ?2, ?3, '2026-11-03', 'USD')`,
    ).run(groupId, adaId, bobId);
    db.query(
      `INSERT INTO bill_session_members (id, bill_session_id, member_name)
       VALUES ('sm1', 'bill-shared', 'Ada'), ('sm2', 'bill-shared', 'Cara')`,
    ).run();

    const adaBills = listVisibleGroupHistory(db, {
      groupId,
      viewer: { id: 101, first_name: "Ada" },
      authMode: "init_data",
    });
    expect(adaBills.map((b) => b.id).sort()).toEqual([
      "bill-ada",
      "bill-shared",
    ]);

    const bobBills = listVisibleGroupHistory(db, {
      groupId,
      viewer: { id: 202, first_name: "Bob" },
      authMode: "init_data",
    });
    expect(bobBills.map((b) => b.id).sort()).toEqual([
      "bill-bob",
      "bill-shared",
    ]);

    const caraBills = listVisibleGroupHistory(db, {
      groupId,
      viewer: { id: 303, first_name: "Cara" },
      authMode: "init_data",
    });
    expect(caraBills.map((b) => b.id)).toEqual(["bill-shared"]);

    const onlyAdaCreated = listVisibleGroupHistory(db, {
      groupId,
      viewer: { id: 101, first_name: "Ada" },
      authMode: "init_data",
      createdByRequested: true,
      createdByTelegramId: 101,
    });
    expect(onlyAdaCreated.map((b) => b.id).sort()).toEqual([
      "bill-ada",
      "bill-shared",
    ]);
  });
});
