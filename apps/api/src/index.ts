import { Hono } from "hono";
import { cors } from "hono/cors";
import { serve } from "@hono/node-server";
import { randomUUID } from "node:crypto";
import {
  createDb,
  BillSessionRepository,
  ChatMemberCacheRepository,
  GroupRepository,
  GroupRosterRepository,
  parsePlaceholderInput
} from "@splitbot/db";
import type { ParsedReceipt } from "@splitbot/shared";
import {
  sanitizeOptionalUserText,
  sanitizeUserText,
  TEXT_LIMITS,
} from "@splitbot/shared";
import { inferOcrCharges } from "./ocrCharges";
import { loadBillCharges, replaceBillCharges } from "./billCharges";
import { env } from "./env";
import { classifyStorageError, StorageService } from "./storage";
import { OpenRouterOcrProvider, toOcrImageDataUrl } from "./ocr";
import { requireCronSecret, requireTelegramAuth } from "./auth";
import { RateLimiter } from "./rateLimit";
import { validateReceiptFile } from "./receiptValidation";
import { computeSettlementTransfers } from "./settlement";
import {
  authorizeBillAnnounce,
  buildBillAnnounceOpenUrl,
  buildBillAnnounceReplyMarkup,
  formatBillAnnounceMessage,
  type BillAnnounceRow
} from "./announce";
import { resolveAnnouncePeople } from "./announcePeople";
import { authorizeRosterChatAccess } from "./roster";
import { backfillRosterFromBotApi } from "./telegramRosterBackfill";
import { buildTelegramDiag, type TelegramDiag } from "./telegramDiag";
import {
  classifyOpenRouterError,
  listRecentPipelineFailures,
  recordPipelineFailure
} from "./pipelineErrors";
import {
  normalizeBillSessionStatus,
  statusAfterOpenWithMembers,
  statusFromPaymentChecklist
} from "./billStatus";
import {
  authorizeBillCreator,
  authorizeBillParticipant,
  viewerIsBillCreator,
  type BillAccessResult
} from "./billAccess";
import { listVisibleGroupHistory } from "./groupHistory";
import { markPayerSharePaid } from "./payerPayment";
import { notifyNewlyAddedMembers } from "./widgets/notifyAdded";

const db = createDb(env.SQLITE_PATH);
const groups = new GroupRepository(db);
const roster = new GroupRosterRepository(db);
const chatMemberCache = new ChatMemberCacheRepository(db, groups, roster);
const sessions = new BillSessionRepository(db);

/** Avoid hammering Telegram when many Mini App clients open the same group. */
const rosterBackfillCooldownMs = 60_000;
const rosterBackfillLastAt = new Map<string, number>();

const storage = new StorageService({
  endpoint: env.S3_ENDPOINT,
  region: env.S3_REGION,
  bucket: env.S3_BUCKET,
  accessKeyId: env.S3_ACCESS_KEY_ID,
  secretAccessKey: env.S3_SECRET_ACCESS_KEY,
  keyPrefix: env.S3_KEY_PREFIX
});
const ocr = new OpenRouterOcrProvider(
  env.OPENROUTER_API_KEY,
  env.OPENROUTER_MODEL,
  env.OPENROUTER_BASE_URL,
  {
    referer: env.TELEGRAM_WEBAPP_URL,
    title: "Splitrr"
  }
);
const OCR_MIN_ITEM_CONFIDENCE = 0.6;

// Per-IP token buckets (single VPS process). Keep headroom so retries after
// OpenRouter/network blips are not blocked; OpenRouter billing/quota is separate.
const uploadLimiter = new RateLimiter(60, 60 / 60);
const ocrLimiter = new RateLimiter(30, 30 / 60);

function clientKey(c: { req: { header: (n: string) => string | undefined } }): string {
  return (
    c.req.header("cf-connecting-ip") ||
    c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ||
    c.req.header("x-real-ip") ||
    "unknown"
  );
}

function validateAndSanitizeParsedReceipt(parsed: ParsedReceipt):
  | { ok: true; receipt: ParsedReceipt }
  | { ok: false; message: string } {
  const normalizedRawText = parsed.rawText.trim();
  const confidenceFiltered: ParsedReceipt = {
    ...parsed,
    merchantName:
      sanitizeOptionalUserText(
        parsed.merchantName,
        TEXT_LIMITS.merchantName,
      ) ?? undefined,
    items: parsed.items
      .map((item) => ({
        ...item,
        name: sanitizeUserText(item.name, TEXT_LIMITS.itemName),
      }))
      .filter((item) => item.name.length > 0)
      .filter((item) => item.confidence >= OCR_MIN_ITEM_CONFIDENCE)
  };

  const inferred = inferOcrCharges(confidenceFiltered);
  const filteredItems = inferred.items.filter(
    (item) => item.confidence >= OCR_MIN_ITEM_CONFIDENCE
  );
  const discountAdjustments = inferred.discountAdjustments
    .filter((d) => d.confidence >= OCR_MIN_ITEM_CONFIDENCE)
    .map((d) => ({
      ...d,
      name:
        sanitizeUserText(d.name, TEXT_LIMITS.chargeLabel) || "Discount",
    }));

  if (
    !normalizedRawText &&
    (filteredItems.length > 0 ||
      discountAdjustments.length > 0 ||
      (inferred.serviceChargeCents ?? 0) > 0 ||
      (inferred.taxCents ?? 0) > 0)
  ) {
    return {
      ok: false,
      message:
        "Receipt looks unreadable. Please upload a clearer image with visible text."
    };
  }

  return {
    ok: true,
    receipt: {
      ...parsed,
      rawText: normalizedRawText,
      items: filteredItems,
      serviceChargeCents: inferred.serviceChargeCents,
      taxCents: inferred.taxCents,
      tipCents: inferred.tipCents,
      serviceChargeRatePct: inferred.serviceChargeRatePct,
      taxRatePct: inferred.taxRatePct,
      discountAdjustments
    }
  };
}

const app = new Hono();

const corsOrigin = env.TELEGRAM_WEBAPP_URL
  ? env.TELEGRAM_WEBAPP_URL.replace(/\/$/, "")
  : env.SPLITBOT_DEV_AUTH_BYPASS
    ? "*"
    : undefined;

app.use(
  "/api/*",
  cors({
    origin: corsOrigin ?? "http://localhost:5173",
    allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: [
      "Content-Type",
      "Authorization",
      "X-Telegram-Init-Data",
      "X-Cron-Secret"
    ],
    credentials: false
  })
);

app.onError((err, c) => {
  console.error("[api]", err);
  const name = err instanceof Error ? err.name : "Error";
  const message = err instanceof Error ? err.message : String(err);
  const storageHit =
    /S3|NoSuchBucket|AccessDenied|checksum|ECONNREFUSED|ENOTFOUND|storage_/i.test(
      `${name} ${message}`
    );
  const openrouterHit =
    /OpenRouter|openrouter|OpenAI|openai|invalid_image|Timeout while downloading/i.test(
      `${name} ${message}`
    );
  const code = storageHit
    ? "storage_uncaught"
    : openrouterHit
      ? "openrouter_uncaught"
      : "internal_error";
  const userMessage = storageHit
    ? "Receipt storage failed unexpectedly. Check S3/R2 env and /api/pipeline/last-failures."
    : openrouterHit
      ? "Receipt OCR failed unexpectedly. Check OPENROUTER_API_KEY / OPENROUTER_MODEL and retry as JPEG/PNG."
      : "Something went wrong while processing the receipt.";

  try {
    recordPipelineFailure({
      stage: c.req.path.includes("/ocr")
        ? "ocr"
        : c.req.path.includes("/receipt")
          ? "upload"
          : "create_bill",
      path: c.req.path,
      code,
      message: userMessage,
      httpStatus: 500
    });
  } catch {
    /* ignore dig ring failures */
  }

  return c.json(
    {
      error: "internal_error",
      code,
      message: userMessage
    },
    500
  );
});

let telegramDiagCache: TelegramDiag | null = null;
let telegramDiagLoadedAt = 0;

async function getTelegramDiagCached(): Promise<TelegramDiag> {
  const now = Date.now();
  if (telegramDiagCache && now - telegramDiagLoadedAt < 60_000) {
    return telegramDiagCache;
  }
  telegramDiagCache = await buildTelegramDiag({
    botToken: env.TELEGRAM_BOT_TOKEN,
    expectedUsername: env.TELEGRAM_BOT_USERNAME
  });
  telegramDiagLoadedAt = now;
  console.info("[api] telegram diag", {
    gitSha: telegramDiagCache.gitSha,
    hmacAlgo: telegramDiagCache.hmacAlgo,
    botId: telegramDiagCache.token.botId,
    tokenSuffix: telegramDiagCache.token.tokenSuffix,
    getMe: telegramDiagCache.getMe,
    tokenMatchesExpectedBot: telegramDiagCache.tokenMatchesExpectedBot
  });
  return telegramDiagCache;
}

// Warm diag at boot (non-blocking).
void getTelegramDiagCached().catch((err) =>
  console.warn("[api] telegram diag warm failed", err)
);

async function healthPayload() {
  const telegram = await getTelegramDiagCached();
  const openrouterKey = env.OPENROUTER_API_KEY?.trim() ?? "";
  return {
    ok: true as const,
    service: "api",
    gitSha: telegram.gitSha,
    hmacAlgo: telegram.hmacAlgo,
    telegram: {
      botId: telegram.token.botId,
      tokenSuffix: telegram.token.tokenSuffix,
      expectedUsername: telegram.expectedUsername,
      getMeUsername: telegram.getMe.username ?? null,
      getMeId: telegram.getMe.id ?? null,
      getMeOk: telegram.getMe.ok,
      getMeError: telegram.getMe.error ?? null,
      tokenMatchesExpectedBot: telegram.tokenMatchesExpectedBot
    },
    openrouter: {
      keyConfigured: openrouterKey.length > 0,
      keySuffix: openrouterKey ? openrouterKey.slice(-4) : null,
      model: env.OPENROUTER_MODEL,
      baseUrl: env.OPENROUTER_BASE_URL
    },
    storage: {
      endpointHost: (() => {
        try {
          return new URL(env.S3_ENDPOINT).host;
        } catch {
          return null;
        }
      })(),
      bucket: env.S3_BUCKET,
      keyPrefix: env.S3_KEY_PREFIX
    }
  };
}

// Local / direct :3000. Public tunnel often maps bare `/health` to the bot.
app.get("/health", async (c) => c.json(await healthPayload()));

app.use("/api/reminders/*", requireCronSecret);
app.use("/api/*", async (c, next) => {
  // Public dig endpoints (tunnel routes `/api/*` → API; bare `/health` hits bot).
  if (
    c.req.path === "/api/health" ||
    c.req.path === "/api/auth/last-failures" ||
    c.req.path === "/api/pipeline/last-failures" ||
    c.req.path.startsWith("/api/reminders/")
  ) {
    return next();
  }
  return requireTelegramAuth(c, next);
});

app.get("/api/health", async (c) => c.json(await healthPayload()));

/** Temporary: last initData auth failures (reasons/shape only — no secrets). */
app.get("/api/auth/last-failures", async (c) => {
  const { listRecentAuthFailures } = await import("./authFailureDebug");
  return c.json({
    ok: true,
    hmacAlgo: (await getTelegramDiagCached()).hmacAlgo,
    failures: listRecentAuthFailures()
  });
});

/** Temporary: last receipt upload/OCR failures (codes only — no image bytes/secrets). */
app.get("/api/pipeline/last-failures", (c) =>
  c.json({
    ok: true,
    failures: listRecentPipelineFailures()
  })
);

/**
 * Mini App / Telegram send Telegram numeric user ids. `bill_sessions.created_by_user_id`
 * FKs to internal `users.id` — upsert the Telegram profile and return that PK.
 */
function resolveCreatorInternalUserId(input: {
  telegramUserId: number | undefined | null;
  authUser: {
    id: number;
    username?: string;
    first_name?: string;
    last_name?: string;
    photo_url?: string;
  } | null;
  groupId?: number;
}): number | null {
  const tgId = input.telegramUserId ?? input.authUser?.id;
  if (tgId == null || !Number.isFinite(Number(tgId))) return null;
  const auth = input.authUser;
  const sameAsAuth = auth != null && Number(auth.id) === Number(tgId);
  const internalId = roster.upsertUser({
    telegramUserId: String(tgId),
    username: sameAsAuth ? auth?.username ?? null : null,
    firstName: sameAsAuth ? auth?.first_name ?? null : null,
    lastName: sameAsAuth ? auth?.last_name ?? null : null,
    photoUrl: sameAsAuth ? auth?.photo_url : undefined
  });
  if (input.groupId != null) {
    roster.addMember(input.groupId, internalId);
  }
  return internalId;
}

function resolveInternalUserIdFromTelegram(
  telegramUserId: number | null
): number | null {
  if (telegramUserId == null || !Number.isFinite(telegramUserId)) return null;
  const row = db
    .query("SELECT id FROM users WHERE telegram_user_id = ?1")
    .get(String(telegramUserId)) as { id: number } | null;
  return row?.id ?? null;
}

function displayNameForInternalUserId(userId: number): string {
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

/**
 * Resolve "who paid" from a bill-member display name.
 * Prefers a real Telegram roster user over a name: synthetic placeholder.
 */
function resolvePaidByInternalUserIdFromName(input: {
  paidByName: string;
  groupId: number | null;
}): number | null {
  const name = sanitizeUserText(input.paidByName, TEXT_LIMITS.memberName);
  if (!name) return null;
  const key = name.toLowerCase();

  if (input.groupId != null) {
    for (const m of roster.listMembers(input.groupId)) {
      if (m.name.trim().toLowerCase() === key) {
        const internal = resolveInternalUserIdFromTelegram(m.tgUserId);
        if (internal != null) return internal;
      }
      const uname = m.username?.trim().toLowerCase().replace(/^@/, "");
      if (uname && (uname === key || `@${uname}` === key)) {
        const internal = resolveInternalUserIdFromTelegram(m.tgUserId);
        if (internal != null) return internal;
      }
    }
  }

  const syntheticTelegramUserId = `name:${key}`;
  db.query(
    `INSERT INTO users (telegram_user_id, first_name)
     VALUES (?1, ?2)
     ON CONFLICT(telegram_user_id) DO UPDATE SET
       first_name = excluded.first_name`,
  ).run(syntheticTelegramUserId, name);
  const row = db
    .query("SELECT id FROM users WHERE telegram_user_id = ?1")
    .get(syntheticTelegramUserId) as { id: number } | null;
  return row?.id ?? null;
}

function billAccessResponse(
  c: { json: (body: unknown, status?: number) => Response },
  result: BillAccessResult
): Response | null {
  if (result.ok) return null;
  return c.json({ error: result.error }, result.status);
}

function requireBillParticipant(
  c: {
    get: (key: "telegramUser" | "authMode") => unknown;
    json: (body: unknown, status?: number) => Response;
  },
  billId: string
): Response | null {
  return billAccessResponse(
    c,
    authorizeBillParticipant({
      db,
      billId,
      viewer: c.get("telegramUser") as {
        id: number;
        first_name?: string;
        last_name?: string;
        username?: string;
      } | null,
      authMode: c.get("authMode") as "init_data" | "dev_bypass" | "cron"
    })
  );
}

function requireBillCreator(
  c: {
    get: (key: "telegramUser" | "authMode") => unknown;
    json: (body: unknown, status?: number) => Response;
  },
  billId: string
): Response | null {
  return billAccessResponse(
    c,
    authorizeBillCreator({
      db,
      billId,
      viewer: c.get("telegramUser") as {
        id: number;
        first_name?: string;
        last_name?: string;
        username?: string;
      } | null,
      authMode: c.get("authMode") as "init_data" | "dev_bypass" | "cron"
    })
  );
}

function paymentDetailsForUserId(userId: number | null): string | null {
  if (userId == null) return null;
  const payer = db
    .query(`SELECT payment_details FROM users WHERE id = ?1`)
    .get(userId) as { payment_details: string | null } | null;
  const details = payer?.payment_details?.trim();
  return details || null;
}

function isAuthUserPayer(input: {
  authUser: { id: number; first_name?: string; last_name?: string; username?: string } | null;
  paidByUserId: number | null;
}): boolean {
  if (input.authUser == null || input.paidByUserId == null) return false;
  const payer = db
    .query(
      `SELECT telegram_user_id, first_name, last_name, username
       FROM users WHERE id = ?1`,
    )
    .get(input.paidByUserId) as {
    telegram_user_id: string;
    first_name: string | null;
    last_name: string | null;
    username: string | null;
  } | null;
  if (!payer) return false;
  if (payer.telegram_user_id === String(input.authUser.id)) return true;
  if (!payer.telegram_user_id.startsWith("name:")) return false;
  const first = input.authUser.first_name?.trim() ?? "";
  const last = input.authUser.last_name?.trim() ?? "";
  const full = `${first} ${last}`.trim().toLowerCase();
  const uname = input.authUser.username?.trim().toLowerCase() ?? "";
  const synthetic = payer.telegram_user_id.slice("name:".length).toLowerCase();
  if (full && full === synthetic) return true;
  if (first && first.toLowerCase() === synthetic) return true;
  if (uname && (uname === synthetic || `@${uname}` === synthetic)) return true;
  return false;
}

app.post("/api/bills", async (c) => {
  try {
    const body = await c.req.json<{
      telegramChatId: string;
      groupTitle: string;
      title: string;
      /** Telegram user id (not internal users.id). */
      createdByUserId?: number;
      /** ISO date YYYY-MM-DD */
      billDate?: string;
      place?: string | null;
      /** ISO 4217 code for manual / empty bills (defaults to USD). */
      currency?: string;
    }>();

    const title = sanitizeUserText(body?.title, TEXT_LIMITS.billTitle);
    if (!body?.telegramChatId?.trim() || !title) {
      return c.json(
        {
          error: "telegramChatId and title are required",
          code: "invalid_bill_body"
        },
        400
      );
    }

    const groupId = groups.upsertGroup(
      body.telegramChatId.trim(),
      sanitizeUserText(body.groupTitle, TEXT_LIMITS.groupTitle) || "Group"
    );
    const billId = randomUUID();
    const authUser = c.get("telegramUser");

    // Must upsert into users first: created_by_user_id FK → users(id), not telegram id.
    const createdByInternalId = resolveCreatorInternalUserId({
      telegramUserId: body.createdByUserId,
      authUser,
      groupId
    });

    sessions.create({
      id: billId,
      groupId,
      title,
      status: "draft",
      createdByUserId: createdByInternalId ?? undefined,
      paidByUserId: createdByInternalId ?? undefined,
      billDate: body.billDate,
      place: sanitizeOptionalUserText(body.place, TEXT_LIMITS.place),
      currency: body.currency
    });

    markPayerSharePaid(
      db,
      billId,
      createdByInternalId != null
        ? displayNameForInternalUserId(createdByInternalId)
        : null
    );

    return c.json({ billId, groupId });
  } catch (err) {
    const anyErr = err as { code?: string; message?: string; name?: string };
    console.error("[create-bill]", err);
    const sqliteCode = anyErr?.code || anyErr?.name || "create_bill_failed";
    recordPipelineFailure({
      stage: "create_bill",
      path: c.req.path,
      code:
        /FOREIGN|CONSTRAINT/i.test(`${sqliteCode} ${anyErr?.message ?? ""}`)
          ? "create_bill_fk"
          : "create_bill_failed",
      message: anyErr?.message?.slice(0, 180) || "Could not create the bill session.",
      httpStatus: 500
    });
    return c.json(
      {
        error: "Could not create the bill session. Try again.",
        code: /FOREIGN|CONSTRAINT/i.test(`${sqliteCode} ${anyErr?.message ?? ""}`)
          ? "create_bill_fk"
          : "create_bill_failed"
      },
      500
    );
  }
});

app.post("/api/bills/:billId/receipt", async (c) => {
  if (!uploadLimiter.take(`upload:${clientKey(c)}`)) {
    return c.json(
      {
        error: "Too many uploads from this network. Wait a moment and try again.",
        code: "local_rate_limited"
      },
      429
    );
  }

  const billId = c.req.param("billId");
  const deniedUpload = requireBillCreator(c, billId);
  if (deniedUpload) return deniedUpload;
  // Auth middleware may have already parsed multipart to read initData.
  const cached = c.get("parsedMultipart");
  let file: unknown = cached?.file ?? null;
  if (!(file instanceof File)) {
    try {
      const formData = await c.req.formData();
      file = formData.get("file");
    } catch (err) {
      console.warn("[api] receipt formData read failed", err);
      file = null;
    }
  }

  if (!(file instanceof File)) {
    return c.json({ error: "file is required", code: "file_required" }, 400);
  }

  const validatedFile = validateReceiptFile(file);
  if (!validatedFile.ok) {
    return c.json(
      { error: validatedFile.message, code: "invalid_receipt_file" },
      400
    );
  }

  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const safeName = (file.name || "receipt.jpg").replace(/[^\w.\-]+/g, "_");
    const key = `${billId}/${Date.now()}-${safeName}`;
    const stored = await storage.putObject(key, bytes, validatedFile.mime);
    const signedUrl = await storage.getSignedUrl(stored.key);

    db.query(
      `INSERT INTO receipt_images (id, bill_session_id, storage_key, mime_type, size_bytes, ocr_status)
       VALUES (?1, ?2, ?3, ?4, ?5, 'pending')`
    ).run(
      randomUUID(),
      billId,
      stored.key,
      stored.contentType,
      stored.sizeBytes
    );

    sessions.updateStatus(billId, "draft");
    return c.json({ key: stored.key, signedUrl });
  } catch (err) {
    const classified = classifyStorageError(err);
    console.error("[receipt-upload]", classified.code, err);
    recordPipelineFailure({
      stage: "upload",
      path: c.req.path,
      code: classified.code,
      message: classified.message,
      httpStatus: classified.status,
      mime: validatedFile.mime,
      sizeBytes: file.size
    });
    return c.json(
      {
        error: classified.message,
        code: classified.code
      },
      classified.status as 502
    );
  }
});

app.post("/api/bills/:billId/ocr", async (c) => {
  if (!ocrLimiter.take(`ocr:${clientKey(c)}`)) {
    return c.json(
      {
        error: "Too many scan requests from this network. Wait a moment and try again.",
        code: "local_rate_limited"
      },
      429
    );
  }

  const billId = c.req.param("billId");
  const deniedOcr = requireBillCreator(c, billId);
  if (deniedOcr) return deniedOcr;
  let body: { storageKey?: string; imageUrl?: string } = {};
  try {
    body = await c.req.json();
  } catch {
    body = {};
  }

  let storageKey = typeof body.storageKey === "string" ? body.storageKey.trim() : "";
  if (!storageKey) {
    const latest = db
      .query(
        `SELECT storage_key FROM receipt_images
         WHERE bill_session_id = ?1
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(billId) as { storage_key: string } | null;
    storageKey = latest?.storage_key ?? "";
  }

  if (!storageKey || !storage.isOwnedKey(storageKey)) {
    return c.json(
      {
        error:
          "Upload a receipt first. OCR only accepts storageKey from this environment (imageUrl is not allowed).",
        code: "missing_storage_key"
      },
      400
    );
  }

  const receiptRow = db
    .query(
      `SELECT id, mime_type FROM receipt_images
       WHERE bill_session_id = ?1 AND storage_key = ?2
       ORDER BY created_at DESC LIMIT 1`
    )
    .get(billId, storageKey) as { id: string; mime_type: string } | null;

  try {
    // Pull bytes from R2 ourselves and send a data URL. OpenRouter/upstream often
    // fails to fetch private R2/S3 signed URLs (Timeout / invalid_image_url).
    const object = await storage.getObjectBytes(storageKey);
    const mime = receiptRow?.mime_type || object.contentType;
    const dataUrl = toOcrImageDataUrl(object.bytes, mime);
    if (!dataUrl.ok) {
      if (receiptRow) {
        db.query(
          `UPDATE receipt_images SET ocr_status = 'failed' WHERE id = ?1`
        ).run(receiptRow.id);
      }
      recordPipelineFailure({
        stage: "ocr",
        path: c.req.path,
        code: "unsupported_ocr_mime",
        message: dataUrl.message,
        httpStatus: 422,
        mime
      });
      return c.json(
        { error: dataUrl.message, code: "unsupported_ocr_mime" },
        422
      );
    }

    const parsed = await ocr.parseReceiptFromImageUrl(dataUrl.dataUrl);
    const validated = validateAndSanitizeParsedReceipt(parsed);
    if (!validated.ok) {
      if (receiptRow) {
        db.query(
          `UPDATE receipt_images SET ocr_status = 'failed' WHERE id = ?1`
        ).run(receiptRow.id);
      }
      recordPipelineFailure({
        stage: "ocr",
        path: c.req.path,
        code: "ocr_unreadable",
        message: validated.message,
        httpStatus: 422,
        mime
      });
      return c.json(
        { error: validated.message, code: "ocr_unreadable" },
        422
      );
    }

    const receipt = validated.receipt;
    sessions.updateCurrency(billId, receipt.currency);

    for (const item of receipt.items) {
      db.query(
        `INSERT INTO bill_items (id, bill_session_id, name, qty, unit_price_cents, total_price_cents, confidence)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`
      ).run(
        randomUUID(),
        billId,
        item.name,
        item.qty,
        item.unitPriceCents,
        item.totalPriceCents,
        item.confidence
      );
    }

    const ocrCharges: Array<{
      chargeType: string;
      amountCents: number;
      label?: string | null;
      ratePct?: number | null;
    }> = [];
    if (receipt.serviceChargeCents) {
      ocrCharges.push({
        chargeType: "service",
        amountCents: receipt.serviceChargeCents,
        label: "Service Charge",
        ratePct: receipt.serviceChargeRatePct ?? null,
      });
    }
    if (receipt.taxCents) {
      ocrCharges.push({
        chargeType: "tax",
        amountCents: receipt.taxCents,
        label: "Tax",
        ratePct: receipt.taxRatePct ?? null,
      });
    }
    if (receipt.tipCents) {
      ocrCharges.push({
        chargeType: "tip",
        amountCents: receipt.tipCents,
        label: "Tip",
      });
    }
    for (const discount of receipt.discountAdjustments ?? []) {
      ocrCharges.push({
        chargeType: "discount",
        amountCents: discount.amountCents,
        label: discount.name?.trim() || "Discount",
      });
    }
    if (ocrCharges.length > 0) {
      replaceBillCharges(db, billId, ocrCharges);
    }

    if (receiptRow) {
      db.query(
        `UPDATE receipt_images SET ocr_status = 'done' WHERE id = ?1`
      ).run(receiptRow.id);
    }

    sessions.updateStatus(billId, "draft");
    return c.json(receipt);
  } catch (err) {
    try {
      if (receiptRow) {
        db.query(
          `UPDATE receipt_images SET ocr_status = 'failed' WHERE id = ?1`
        ).run(receiptRow.id);
      }
    } catch (markErr) {
      console.warn("[ocr] failed to mark receipt failed", markErr);
    }

    // Prefer storage classification when GetObject failed; else OpenRouter.
    const errObj = err as {
      name?: string;
      message?: string;
      Code?: string;
      $metadata?: { httpStatusCode?: number };
      status?: number;
    };
    const isStorageErr = Boolean(
      errObj?.$metadata ||
        /S3|NoSuchKey|NotFound|AccessDenied|storage_/i.test(
          `${errObj?.name ?? ""} ${errObj?.Code ?? ""} ${errObj?.message ?? ""}`
        )
    );
    const classified = isStorageErr
      ? {
          ...classifyStorageError(err),
          openrouterStatus: undefined as number | undefined,
          openrouterCode: undefined as string | undefined
        }
      : classifyOpenRouterError(err);

    console.error("[ocr]", classified.code, err);
    try {
      recordPipelineFailure({
        stage: "ocr",
        path: c.req.path,
        code: classified.code,
        message: classified.message,
        httpStatus: classified.status,
        openrouterStatus: classified.openrouterStatus,
        openrouterCode: classified.openrouterCode,
        mime: receiptRow?.mime_type
      });
    } catch {
      /* ignore */
    }
    return c.json(
      {
        error: classified.message,
        code: classified.code,
        openrouterStatus: classified.openrouterStatus ?? null,
        openrouterCode: classified.openrouterCode ?? null
      },
      classified.status as 502
    );
  }
});

app.post("/api/bills/:billId/assignments", async (c) => {
  const billId = c.req.param("billId");
  const deniedAssign = requireBillCreator(c, billId);
  if (deniedAssign) return deniedAssign;
  const body = await c.req.json<{
    itemId: string;
    members: Array<{ userId: number; weight: number }>;
  }>();

  db.query("DELETE FROM item_assignments WHERE bill_item_id = ?1").run(body.itemId);

  for (const member of body.members) {
    db.query(
      `INSERT INTO item_assignments (id, bill_item_id, user_id, weight) VALUES (?1, ?2, ?3, ?4)`
    ).run(randomUUID(), body.itemId, member.userId, member.weight);
  }

  db.query(
    `INSERT INTO activity_events (id, bill_session_id, event_type, payload_json)
     VALUES (?1, ?2, 'item_assigned', json_object('itemId', ?3))`
  ).run(randomUUID(), billId, body.itemId);

  return c.json({ ok: true });
});

app.get("/api/bills/:billId", (c) => {
  const billId = c.req.param("billId");
  const deniedGet = requireBillParticipant(c, billId);
  if (deniedGet) return deniedGet;
  const session = db
    .query(
      `SELECT id, title, status, currency, bill_date, place,
              created_by_user_id, paid_by_user_id
       FROM bill_sessions
       WHERE id = ?1`
    )
    .get(billId) as
    | {
        id: string;
        title: string;
        status: string;
        currency: string;
        bill_date: string;
        place: string | null;
        created_by_user_id: number | null;
        paid_by_user_id: number | null;
      }
    | null;

  if (!session) {
    return c.json({ error: "Bill not found" }, 404);
  }

  const paidByUserId =
    session.paid_by_user_id ?? session.created_by_user_id ?? null;
  const paidByName =
    paidByUserId != null ? displayNameForInternalUserId(paidByUserId) : null;
  const paymentDetails = paymentDetailsForUserId(paidByUserId);
  const authUser = c.get("telegramUser");
  const isCurrentUserPayer = isAuthUserPayer({
    authUser,
    paidByUserId,
  });
  const isCurrentUserCreator =
    c.get("authMode") === "dev_bypass" ||
    viewerIsBillCreator(db, billId, authUser);

  const items = db
    .query(
      `SELECT id, name, total_price_cents
       FROM bill_items
       WHERE bill_session_id = ?1
       ORDER BY created_at ASC`
    )
    .all(billId) as Array<{
    id: string;
    name: string;
    total_price_cents: number;
  }>;

  const mappedItems = items.map((item) => {
    const assignees = db
      .query(
        `SELECT COALESCE(NULLIF(trim(u.first_name), ''), NULLIF(trim(u.username), ''), u.telegram_user_id) AS display_name
         FROM item_assignments a
         JOIN users u ON u.id = a.user_id
         WHERE a.bill_item_id = ?1
         ORDER BY a.created_at ASC`
      )
      .all(item.id) as Array<{ display_name: string | null }>;
    return {
      id: item.id,
      name: item.name,
      totalPriceCents: item.total_price_cents,
      assignees: assignees
        .map((a) => a.display_name?.trim() ?? "")
        .filter(Boolean),
    };
  });

  const storedMembers = db
    .query(
      `SELECT member_name
       FROM bill_session_members
       WHERE bill_session_id = ?1
       ORDER BY created_at ASC`
    )
    .all(billId) as Array<{ member_name: string }>;

  const members: string[] = [];
  const seenMembers = new Set<string>();
  for (const row of storedMembers) {
    const name = row.member_name.trim();
    if (!name || seenMembers.has(name)) continue;
    seenMembers.add(name);
    members.push(name);
  }
  // Back-compat: bills saved before bill_session_members still expose assignees.
  for (const item of mappedItems) {
    for (const name of item.assignees) {
      if (!name || seenMembers.has(name)) continue;
      seenMembers.add(name);
      members.push(name);
    }
  }

  // Match bill members to Telegram roster users for photo_url / tg ids.
  const sessionGroup = db
    .query("SELECT group_id FROM bill_sessions WHERE id = ?1")
    .get(billId) as { group_id: number } | null;
  const rosterRows =
    sessionGroup == null
      ? []
      : (db
          .query(
            `SELECT u.telegram_user_id AS telegram_user_id,
                    u.username AS username,
                    u.first_name AS first_name,
                    u.last_name AS last_name,
                    u.photo_url AS photo_url
             FROM group_members gm
             JOIN users u ON u.id = gm.user_id
             WHERE gm.group_id = ?1`
          )
          .all(sessionGroup.group_id) as Array<{
          telegram_user_id: string;
          username: string | null;
          first_name: string | null;
          last_name: string | null;
          photo_url: string | null;
        }>);

  type RosterHit = {
    tgUserId: number | null;
    photoUrl: string | null;
  };
  const rosterByKey = new Map<string, RosterHit>();
  for (const row of rosterRows) {
    if (row.telegram_user_id.startsWith("name:")) continue;
    if (row.telegram_user_id.startsWith("web-")) continue;
    const tgUserId = Number(row.telegram_user_id);
    const hit: RosterHit = {
      tgUserId: Number.isFinite(tgUserId) ? tgUserId : null,
      photoUrl: row.photo_url?.trim() || null,
    };
    const first = row.first_name?.trim() ?? "";
    const last = row.last_name?.trim() ?? "";
    const full = `${first} ${last}`.trim();
    const username = row.username?.trim() ?? "";
    for (const keyRaw of [full, first, username, username ? `@${username.replace(/^@/, "")}` : ""]) {
      const key = keyRaw.trim().toLowerCase();
      if (!key) continue;
      const existing = rosterByKey.get(key);
      if (!existing) {
        rosterByKey.set(key, hit);
      } else if (!existing.photoUrl && hit.photoUrl) {
        rosterByKey.set(key, hit);
      }
    }
  }

  const memberProfiles = members.map((name) => {
    const hit = rosterByKey.get(name.trim().toLowerCase());
    return {
      name,
      photoUrl: hit?.photoUrl ?? null,
      tgUserId: hit?.tgUserId ?? null,
    };
  });

  const charges = loadBillCharges(db, billId);

  const status = normalizeBillSessionStatus(session.status);
  return c.json({
    id: session.id,
    title: session.title,
    status,
    currency: session.currency,
    billDate: session.bill_date,
    place: session.place,
    settled: status === "completed",
    members,
    memberProfiles,
    items: mappedItems,
    charges,
    /** Who fronted the merchant (display name). */
    paidByName,
    /** Payer payment copy-text so members can reimburse. */
    paymentDetails,
    /** True when the authenticated viewer is the payer (can edit payment details). */
    isCurrentUserPayer,
    /** True when the authenticated viewer created the bill (can edit/delete). */
    isCurrentUserCreator,
  });
});

app.patch("/api/me/payment-details", async (c) => {
  const authUser = c.get("telegramUser");
  if (!authUser?.id) {
    return c.json({ error: "Authentication required" }, 401);
  }
  let body: { paymentDetails?: string | null } = {};
  try {
    body = await c.req.json<{ paymentDetails?: string | null }>();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  const raw =
    body.paymentDetails == null ? "" : String(body.paymentDetails);
  const clipped = sanitizeUserText(raw, TEXT_LIMITS.paymentDetails);
  const next = clipped || null;

  const internalId = roster.upsertUser({
    telegramUserId: String(authUser.id),
    username: authUser.username ?? null,
    firstName: authUser.first_name ?? null,
    lastName: authUser.last_name ?? null,
    photoUrl: authUser.photo_url,
  });

  db.query(`UPDATE users SET payment_details = ?2 WHERE id = ?1`).run(
    internalId,
    next,
  );

  return c.json({ ok: true, paymentDetails: next });
});

app.patch("/api/bills/:billId", async (c) => {
  const billId = c.req.param("billId");
  const deniedPatch = requireBillCreator(c, billId);
  if (deniedPatch) return deniedPatch;
  const body = await c.req.json<{
    title?: string;
    billDate?: string;
    place?: string | null;
    members?: string[];
    /** Display name of who fronted the merchant. */
    paidByName?: string | null;
    items?: Array<{
      id?: string;
      name: string;
      totalPriceCents: number;
      assignees?: string[];
    }>;
    charges?: Array<{
      id?: string;
      chargeType: string;
      amountCents: number;
      label?: string | null;
      ratePct?: number | null;
    }>;
  }>();
  const nextTitle = sanitizeUserText(body.title, TEXT_LIMITS.billTitle);
  if (!nextTitle) {
    return c.json({ error: "title is required" }, 400);
  }

  const exists = db
    .query("SELECT id, status FROM bill_sessions WHERE id = ?1")
    .get(billId) as { id: string; status: string } | null;
  if (!exists) {
    return c.json({ error: "Bill not found" }, 404);
  }

  const nextPlace =
    body.place === undefined
      ? "__KEEP__"
      : (sanitizeOptionalUserText(body.place, TEXT_LIMITS.place) ?? "");

  db.query(
    `UPDATE bill_sessions
     SET title = ?2,
         bill_date = COALESCE(?3, bill_date),
         place = CASE WHEN ?4 = '__KEEP__' THEN place ELSE NULLIF(?4, '') END,
         updated_at = datetime('now')
     WHERE id = ?1`
  ).run(
    billId,
    nextTitle,
    body.billDate?.trim() || null,
    nextPlace,
  );

  const sessionMeta = db
    .query("SELECT group_id FROM bill_sessions WHERE id = ?1")
    .get(billId) as { group_id: number } | null;
  const groupId = sessionMeta?.group_id ?? null;

  if (body.paidByName !== undefined) {
    const paidByInternalId =
      body.paidByName == null || !String(body.paidByName).trim()
        ? null
        : resolvePaidByInternalUserIdFromName({
            paidByName: String(body.paidByName),
            groupId,
          });
    db.query(
      `UPDATE bill_sessions
       SET paid_by_user_id = ?2, updated_at = datetime('now')
       WHERE id = ?1`,
    ).run(billId, paidByInternalId);
    if (paidByInternalId != null && groupId != null) {
      db.query(
        `INSERT OR IGNORE INTO group_members (group_id, user_id)
         VALUES (?1, ?2)`,
      ).run(groupId, paidByInternalId);
    }
  }

  const upsertUserByName = db.query(
    `INSERT INTO users (telegram_user_id, first_name)
     VALUES (?1, ?2)
     ON CONFLICT(telegram_user_id) DO UPDATE SET
       first_name = excluded.first_name`
  );
  const getUserByTelegramId = db.query(
    "SELECT id FROM users WHERE telegram_user_id = ?1"
  );
  const upsertGroupMember = db.query(
    `INSERT OR IGNORE INTO group_members (group_id, user_id)
     VALUES (?1, ?2)`
  );

  const resolveNamedUserId = (displayName: string): number | null => {
    const syntheticTelegramUserId = `name:${displayName.toLowerCase()}`;
    upsertUserByName.run(syntheticTelegramUserId, displayName);
    const row = getUserByTelegramId.get(syntheticTelegramUserId) as
      | { id: number }
      | null;
    return row?.id ?? null;
  };

  if (Array.isArray(body.items)) {
    db.query("DELETE FROM bill_items WHERE bill_session_id = ?1").run(billId);
    const insertAssignment = db.query(
      `INSERT OR IGNORE INTO item_assignments (id, bill_item_id, user_id, weight)
       VALUES (?1, ?2, ?3, 1)`
    );

    for (const item of body.items) {
      const name = sanitizeUserText(item.name, TEXT_LIMITS.itemName);
      const total = Number(item.totalPriceCents);
      if (!name || !Number.isFinite(total) || total <= 0) continue;
      const itemId = item.id ?? randomUUID();
      db.query(
        `INSERT INTO bill_items (id, bill_session_id, name, qty, unit_price_cents, total_price_cents, confidence)
         VALUES (?1, ?2, ?3, 1, ?4, ?4, 1)`
      ).run(itemId, billId, name, Math.round(total));

      for (const rawAssignee of item.assignees ?? []) {
        const assigneeName = sanitizeUserText(
          rawAssignee,
          TEXT_LIMITS.memberName,
        );
        if (!assigneeName) continue;
        const userId = resolveNamedUserId(assigneeName);
        if (!userId) continue;
        if (groupId != null) {
          upsertGroupMember.run(groupId, userId);
        }
        insertAssignment.run(randomUUID(), itemId, userId);
      }
    }
  }

  if (Array.isArray(body.charges)) {
    replaceBillCharges(db, billId, body.charges);
  }

  const previousMembers = (
    db
      .query(
        `SELECT member_name FROM bill_session_members WHERE bill_session_id = ?1`,
      )
      .all(billId) as Array<{ member_name: string }>
  ).map((r) => r.member_name);

  let memberCountForStatus = 0;
  let nextMembersForNotify: string[] | null = null;
  if (Array.isArray(body.members)) {
    db.query("DELETE FROM bill_session_members WHERE bill_session_id = ?1").run(
      billId
    );
    const insertMember = db.query(
      `INSERT OR IGNORE INTO bill_session_members (
         id, bill_session_id, member_name, is_placeholder, placeholder_username
       ) VALUES (?1, ?2, ?3, ?4, ?5)`
    );
    const rosterNames = new Set<string>();
    const rosterUsernames = new Set<string>();
    if (groupId != null) {
      for (const m of roster.listMembers(groupId)) {
        rosterNames.add(m.name.trim().toLowerCase());
        if (m.username?.trim()) {
          rosterUsernames.add(m.username.trim().toLowerCase().replace(/^@/, ""));
        }
      }
    }
    const seen = new Set<string>();
    const nextMembers: string[] = [];
    for (const raw of body.members) {
      const parsed = parsePlaceholderInput(
        sanitizeUserText(raw, TEXT_LIMITS.memberName),
      );
      const memberName = sanitizeUserText(
        parsed.memberName,
        TEXT_LIMITS.memberName,
      );
      if (!memberName) continue;
      const key = memberName.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      nextMembers.push(memberName);

      const onRoster =
        rosterNames.has(memberName.toLowerCase()) ||
        (parsed.placeholderUsername != null &&
          rosterUsernames.has(parsed.placeholderUsername));
      const isPlaceholder = !onRoster;
      insertMember.run(
        randomUUID(),
        billId,
        memberName,
        isPlaceholder ? 1 : 0,
        isPlaceholder ? parsed.placeholderUsername : null
      );
      // Keep synthetic users + group roster in sync for settlements/export.
      const userId = resolveNamedUserId(memberName);
      if (userId != null && groupId != null) {
        upsertGroupMember.run(groupId, userId);
      }
    }
    memberCountForStatus = seen.size;
    nextMembersForNotify = nextMembers;
  } else if (Array.isArray(body.items)) {
    // Older clients omit members: derive from assignees so the roster sticks.
    const derived = new Set<string>();
    for (const item of body.items) {
      for (const raw of item.assignees ?? []) {
        const name = sanitizeUserText(raw, TEXT_LIMITS.memberName);
        if (name) derived.add(name);
      }
    }
    if (derived.size > 0) {
      db.query(
        "DELETE FROM bill_session_members WHERE bill_session_id = ?1"
      ).run(billId);
      const insertMember = db.query(
        `INSERT OR IGNORE INTO bill_session_members (
           id, bill_session_id, member_name, is_placeholder, placeholder_username
         ) VALUES (?1, ?2, ?3, ?4, ?5)`
      );
      const rosterNames = new Set(
        groupId != null
          ? roster.listMembers(groupId).map((m) => m.name.trim().toLowerCase())
          : [],
      );
      const nextMembers: string[] = [];
      for (const memberName of derived) {
        nextMembers.push(memberName);
        const parsed = parsePlaceholderInput(memberName);
        const onRoster = rosterNames.has(memberName.trim().toLowerCase());
        const isPlaceholder = !onRoster;
        insertMember.run(
          randomUUID(),
          billId,
          memberName,
          isPlaceholder ? 1 : 0,
          isPlaceholder ? parsed.placeholderUsername : null,
        );
      }
      memberCountForStatus = derived.size;
      nextMembersForNotify = nextMembers;
    }
  } else {
    const countRow = db
      .query(
        `SELECT COUNT(*) AS count FROM bill_session_members WHERE bill_session_id = ?1`
      )
      .get(billId) as { count: number };
    memberCountForStatus = Number(countRow.count) || 0;
  }

  // Opening / saving with members promotes draft → pending (not stuck as draft).
  const nextStatus = statusAfterOpenWithMembers({
    currentStatus: exists.status,
    memberCount: memberCountForStatus,
  });
  if (nextStatus !== normalizeBillSessionStatus(exists.status)) {
    sessions.updateStatus(billId, nextStatus);
  } else if (
    exists.status === "active" ||
    exists.status === "settled"
  ) {
    sessions.updateStatus(billId, nextStatus);
  }

  if (nextMembersForNotify) {
    // Await so pending undeliverable rows exist before a subsequent share/announce.
    try {
      await notifyNewlyAddedMembers({
        db,
        botToken: env.TELEGRAM_BOT_TOKEN,
        billId,
        previousMembers,
        nextMembers: nextMembersForNotify,
        botUsername: env.TELEGRAM_BOT_USERNAME,
        miniAppShortName: env.TELEGRAM_MINI_APP_SHORT_NAME,
      });
    } catch (err) {
      console.warn("[widgets] notify added", err);
    }
  }

  const paidByNameForMark =
    body.paidByName === undefined
      ? null
      : body.paidByName == null
        ? null
        : String(body.paidByName);
  markPayerSharePaid(db, billId, paidByNameForMark);

  return c.json({ ok: true });
});

app.delete("/api/bills/:billId", (c) => {
  const billId = c.req.param("billId");
  const deniedDelete = requireBillCreator(c, billId);
  if (deniedDelete) return deniedDelete;
  const deleted = db
    .query("DELETE FROM bill_sessions WHERE id = ?1")
    .run(billId);

  if (!deleted.changes) {
    return c.json({ error: "Bill not found" }, 404);
  }

  return c.json({ ok: true });
});

app.post("/api/bills/:billId/announce", async (c) => {
  const billId = c.req.param("billId");
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    return c.json({ error: "TELEGRAM_BOT_TOKEN required for announce" }, 503);
  }

  const bill = db
    .query(
      `SELECT bs.id AS billId, bs.title AS title, bs.status AS status,
              bs.currency AS currency, bs.bill_date AS billDate, bs.place AS place,
              g.telegram_chat_id AS telegramChatId
       FROM bill_sessions bs
       JOIN groups g ON g.id = bs.group_id
       WHERE bs.id = ?1`
    )
    .get(billId) as BillAnnounceRow | null;

  if (!bill) {
    return c.json({ error: "Bill not found" }, 404);
  }

  const deniedAnnounce = requireBillCreator(c, billId);
  if (deniedAnnounce) return deniedAnnounce;

  if (!bill.telegramChatId?.trim()) {
    return c.json({ error: "group_chat_missing" }, 400);
  }

  const authUser = c.get("telegramUser");
  const auth = authorizeBillAnnounce(bill, {
    authMode: c.get("authMode"),
    initData: c.get("initData"),
    telegramUserId: authUser?.id ?? null
  });
  if (!auth.ok) {
    return c.json({ error: auth.error }, auth.status);
  }

  const openUrl = buildBillAnnounceOpenUrl({
    botUsername: env.TELEGRAM_BOT_USERNAME,
    shortName: env.TELEGRAM_MINI_APP_SHORT_NAME,
    telegramChatId: bill.telegramChatId,
    billId
  });

  const people = resolveAnnouncePeople(db, billId);

  const text = formatBillAnnounceMessage(bill, {
    openUrl,
    people,
  });
  const replyMarkup = buildBillAnnounceReplyMarkup({ openUrl });

  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: bill.telegramChatId,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
        reply_markup: replyMarkup
      })
    });
    if (!res.ok) {
      const errText = await res.text();
      console.error("[announce]", bill.telegramChatId, errText);
      db.query(
        `INSERT INTO activity_events (id, bill_session_id, event_type, payload_json)
         VALUES (?1, ?2, 'announce_failed', ?3)`
      ).run(
        randomUUID(),
        billId,
        JSON.stringify({ status: res.status, body: errText.slice(0, 500) })
      );
      return c.json({ error: "telegram_send_failed" }, 502);
    }

    db.query(
      `INSERT INTO activity_events (id, bill_session_id, event_type, payload_json)
       VALUES (?1, ?2, 'announce_sent', ?3)`
    ).run(
      randomUUID(),
      billId,
      JSON.stringify({
        telegramChatId: bill.telegramChatId,
        byUserId: authUser?.id ?? null
      })
    );

    // Sharing to the group opens the bill for members → pending.
    const memberCountRow = db
      .query(
        `SELECT COUNT(*) AS count FROM bill_session_members WHERE bill_session_id = ?1`
      )
      .get(billId) as { count: number };
    const nextStatus = statusAfterOpenWithMembers({
      currentStatus: bill.status,
      memberCount: Math.max(Number(memberCountRow.count) || 0, 1),
    });
    sessions.updateStatus(billId, nextStatus);

    return c.json({ ok: true, openUrl });
  } catch (err) {
    console.error("[announce]", err);
    return c.json({ error: "telegram_send_failed" }, 502);
  }
});

app.post("/api/bills/:billId/settlements/compute", async (c) => {
  const billId = c.req.param("billId");
  let body: { paidByUserId?: number } = {};
  try {
    body = await c.req.json<{ paidByUserId?: number }>();
  } catch {
    body = {};
  }
  const authUser = c.get("telegramUser");
  const paidByUserId =
    typeof body.paidByUserId === "number" && Number.isFinite(body.paidByUserId)
      ? body.paidByUserId
      : authUser?.id;

  if (typeof paidByUserId !== "number" || !Number.isFinite(paidByUserId)) {
    return c.json(
      { error: "paidByUserId is required (who paid the merchant)" },
      400
    );
  }

  // Resolve Telegram user id → internal users.id when needed
  let payerInternalId = paidByUserId;
  const byPk = db
    .query("SELECT id FROM users WHERE id = ?1")
    .get(paidByUserId) as { id: number } | null;
  if (!byPk) {
    const byTg = db
      .query("SELECT id FROM users WHERE telegram_user_id = ?1")
      .get(String(paidByUserId)) as { id: number } | null;
    if (byTg) {
      payerInternalId = byTg.id;
    } else {
      const inserted = db
        .query(
          `INSERT INTO users (telegram_user_id, first_name)
           VALUES (?1, ?2)
           RETURNING id`
        )
        .get(String(paidByUserId), authUser?.first_name ?? "Payer") as {
        id: number;
      };
      payerInternalId = inserted.id;
    }
  }

  db.query("DELETE FROM settlements WHERE bill_session_id = ?1").run(billId);

  const items = db
    .query(
      `SELECT i.id AS itemId, i.total_price_cents AS totalPriceCents,
              a.user_id AS userId, a.weight AS weight
       FROM bill_items i
       LEFT JOIN item_assignments a ON a.bill_item_id = i.id
       WHERE i.bill_session_id = ?1`
    )
    .all(billId) as Array<{
    itemId: string;
    totalPriceCents: number;
    userId: number | null;
    weight: number | null;
  }>;

  const charges = db
    .query(
      `SELECT amount_cents AS amountCents FROM charges WHERE bill_session_id = ?1`
    )
    .all(billId) as Array<{ amountCents: number }>;

  const transfers = computeSettlementTransfers({
    items,
    charges,
    paidByUserId: payerInternalId
  });

  for (const t of transfers) {
    db.query(
      `INSERT INTO settlements (id, bill_session_id, payer_user_id, payee_user_id, amount_cents)
       VALUES (?1, ?2, ?3, ?4, ?5)`
    ).run(randomUUID(), billId, t.payerUserId, t.payeeUserId, t.amountCents);
  }

  sessions.updateStatus(billId, "pending");
  return c.json({ ok: true, transfers: transfers.length });
});

app.post("/api/settlements/:settlementId/paid", (c) => {
  const settlementId = c.req.param("settlementId");
  const settlement = db
    .query("SELECT bill_session_id FROM settlements WHERE id = ?1")
    .get(settlementId) as { bill_session_id: string } | null;

  db.query(
    `UPDATE settlements SET status = 'paid', updated_at = datetime('now') WHERE id = ?1`
  ).run(settlementId);

  if (settlement) {
    const pending = db
      .query(
        `SELECT COUNT(*) as count
         FROM settlements
         WHERE bill_session_id = ?1 AND status != 'paid'`
      )
      .get(settlement.bill_session_id) as { count: number };

    if (pending.count === 0) {
      sessions.updateStatus(settlement.bill_session_id, "completed");
    }
  }

  return c.json({ ok: true });
});

app.get("/api/bills/:billId/payment-status", (c) => {
  const billId = c.req.param("billId");
  const deniedStatusGet = requireBillParticipant(c, billId);
  if (deniedStatusGet) return deniedStatusGet;
  const membersFromSession = db
    .query(
      `SELECT member_name, created_at
       FROM bill_session_members
       WHERE bill_session_id = ?1
       ORDER BY created_at ASC`
    )
    .all(billId) as Array<{ member_name: string; created_at: string }>;

  const membersFromAssignments = db
    .query(
      `SELECT
         COALESCE(NULLIF(trim(u.first_name), ''), NULLIF(trim(u.username), ''), u.telegram_user_id) AS display_name,
         MIN(a.created_at) AS first_assigned_at
       FROM bill_items i
       JOIN item_assignments a ON a.bill_item_id = i.id
       JOIN users u ON u.id = a.user_id
       WHERE i.bill_session_id = ?1
       GROUP BY display_name
       ORDER BY first_assigned_at ASC`
    )
    .all(billId) as Array<{
    display_name: string | null;
    first_assigned_at: string;
  }>;

  const paymentRows = db
    .query(
      `SELECT member_name, paid
       FROM bill_member_payment_status
       WHERE bill_session_id = ?1`
    )
    .all(billId) as Array<{ member_name: string; paid: number }>;
  const paidByName = new Map<string, boolean>();
  for (const row of paymentRows) {
    const name = row.member_name.trim();
    if (!name) continue;
    paidByName.set(name, row.paid === 1);
  }

  const orderedNames: string[] = [];
  const seen = new Set<string>();
  for (const row of membersFromSession) {
    const name = row.member_name.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    orderedNames.push(name);
  }
  for (const row of membersFromAssignments) {
    const name = row.display_name?.trim() ?? "";
    if (!name || seen.has(name)) continue;
    seen.add(name);
    orderedNames.push(name);
  }
  for (const row of paymentRows) {
    const name = row.member_name.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    orderedNames.push(name);
  }

  return c.json({
    members: orderedNames.map((name) => ({
      name,
      paid: paidByName.get(name) ?? false,
    })),
    /** Honor-system checklist — not payment-processor settlement. */
    trackingMode: "manual_checklist" as const,
  });
});

app.post("/api/bills/:billId/payment-status", async (c) => {
  const billId = c.req.param("billId");
  const deniedStatusPost = requireBillParticipant(c, billId);
  if (deniedStatusPost) return deniedStatusPost;
  const body = await c.req.json<{ name?: string; paid?: boolean }>();
  const name = sanitizeUserText(body.name, TEXT_LIMITS.memberName);
  if (!name) {
    return c.json({ error: "name is required" }, 400);
  }
  if (typeof body.paid !== "boolean") {
    return c.json({ error: "paid must be boolean" }, 400);
  }

  const exists = db
    .query(
      "SELECT id FROM bill_sessions WHERE id = ?1"
    )
    .get(billId) as { id: string } | null;
  if (!exists) {
    return c.json({ error: "Bill not found" }, 404);
  }

  db.query(
    `INSERT INTO bill_member_payment_status (id, bill_session_id, member_name, paid)
     VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(bill_session_id, member_name) DO UPDATE SET
       paid = excluded.paid,
       updated_at = datetime('now')`
  ).run(randomUUID(), billId, name, body.paid ? 1 : 0);

  // Prefer honor-system checklist for status: all paid → completed, else pending.
  const membersFromSession = db
    .query(
      `SELECT member_name
       FROM bill_session_members
       WHERE bill_session_id = ?1
       ORDER BY created_at ASC`
    )
    .all(billId) as Array<{ member_name: string }>;
  const membersFromAssignments = db
    .query(
      `SELECT
         COALESCE(NULLIF(trim(u.first_name), ''), NULLIF(trim(u.username), ''), u.telegram_user_id) AS display_name
       FROM bill_items i
       JOIN item_assignments a ON a.bill_item_id = i.id
       JOIN users u ON u.id = a.user_id
       WHERE i.bill_session_id = ?1
       GROUP BY display_name`
    )
    .all(billId) as Array<{ display_name: string | null }>;
  const paymentRows = db
    .query(
      `SELECT member_name, paid
       FROM bill_member_payment_status
       WHERE bill_session_id = ?1`
    )
    .all(billId) as Array<{ member_name: string; paid: number }>;

  const orderedNames: string[] = [];
  const seenNames = new Set<string>();
  for (const row of membersFromSession) {
    const n = row.member_name.trim();
    if (!n || seenNames.has(n)) continue;
    seenNames.add(n);
    orderedNames.push(n);
  }
  for (const row of membersFromAssignments) {
    const n = row.display_name?.trim() ?? "";
    if (!n || seenNames.has(n)) continue;
    seenNames.add(n);
    orderedNames.push(n);
  }
  for (const row of paymentRows) {
    const n = row.member_name.trim();
    if (!n || seenNames.has(n)) continue;
    seenNames.add(n);
    orderedNames.push(n);
  }

  const paidByName = new Map<string, boolean>();
  for (const row of paymentRows) {
    const n = row.member_name.trim();
    if (!n) continue;
    paidByName.set(n, row.paid === 1);
  }

  const current = db
    .query("SELECT status FROM bill_sessions WHERE id = ?1")
    .get(billId) as { status: string } | null;
  const nextStatus = statusFromPaymentChecklist({
    memberNames: orderedNames,
    paidByName,
    currentStatus: current?.status,
  });
  sessions.updateStatus(billId, nextStatus);

  return c.json({ ok: true, status: nextStatus });
});

/** Participant names for history cards (session members, else item assignees). */
function loadMembersByBillIds(billIds: string[]): Map<string, string[]> {
  const byBill = new Map<string, string[]>();
  const seenByBill = new Map<string, Set<string>>();
  if (billIds.length === 0) return byBill;

  const placeholders = billIds.map((_, i) => `?${i + 1}`).join(", ");

  const push = (billId: string, rawName: string | null | undefined) => {
    const name = rawName?.trim() ?? "";
    if (!name) return;
    let seen = seenByBill.get(billId);
    if (!seen) {
      seen = new Set();
      seenByBill.set(billId, seen);
    }
    if (seen.has(name)) return;
    seen.add(name);
    const list = byBill.get(billId);
    if (list) list.push(name);
    else byBill.set(billId, [name]);
  };

  const sessionRows = db
    .query(
      `SELECT bill_session_id, member_name
       FROM bill_session_members
       WHERE bill_session_id IN (${placeholders})
       ORDER BY created_at ASC`
    )
    .all(...billIds) as Array<{
    bill_session_id: string;
    member_name: string;
  }>;
  for (const row of sessionRows) {
    push(row.bill_session_id, row.member_name);
  }

  const missingIds = billIds.filter((id) => (byBill.get(id)?.length ?? 0) === 0);
  if (missingIds.length > 0) {
    const missingPlaceholders = missingIds
      .map((_, i) => `?${i + 1}`)
      .join(", ");
    const assigneeRows = db
      .query(
        `SELECT i.bill_session_id AS bill_session_id,
                COALESCE(
                  NULLIF(trim(u.first_name), ''),
                  NULLIF(trim(u.username), ''),
                  u.telegram_user_id
                ) AS display_name,
                MIN(a.created_at) AS first_assigned_at
         FROM bill_items i
         JOIN item_assignments a ON a.bill_item_id = i.id
         JOIN users u ON u.id = a.user_id
         WHERE i.bill_session_id IN (${missingPlaceholders})
         GROUP BY i.bill_session_id, display_name
         ORDER BY first_assigned_at ASC`
      )
      .all(...missingIds) as Array<{
      bill_session_id: string;
      display_name: string | null;
    }>;
    for (const row of assigneeRows) {
      push(row.bill_session_id, row.display_name);
    }
  }

  return byBill;
}

function mapHistoryRows(
  rows: Array<{
    id: string;
    title: string;
    status: string;
    currency: string;
    bill_date: string;
    place: string | null;
    created_at: string;
  }>,
  viewer: {
    id: number;
    first_name?: string;
    last_name?: string;
    username?: string;
  } | null,
  authMode: "init_data" | "dev_bypass" | "cron"
) {
  const membersByBill = loadMembersByBillIds(rows.map((row) => row.id));
  return rows.map((row) => {
    const status = normalizeBillSessionStatus(row.status);
    return {
      id: row.id,
      title: row.title,
      status,
      currency: row.currency,
      billDate: row.bill_date,
      place: row.place,
      settled: status === "completed",
      createdAt: row.created_at,
      members: membersByBill.get(row.id) ?? [],
      isCurrentUserCreator:
        authMode === "dev_bypass" || viewerIsBillCreator(db, row.id, viewer),
    };
  });
}

app.get("/api/groups/:groupId/history", (c) => {
  const groupId = c.req.param("groupId");
  const createdByTelegramRaw = c.req.query("createdByUserId");
  const createdByTelegram = createdByTelegramRaw
    ? Number(createdByTelegramRaw)
    : null;
  const rows = listVisibleGroupHistory(db, {
    groupId: Number(groupId),
    viewer: c.get("telegramUser"),
    authMode: c.get("authMode"),
    createdByRequested: Boolean(createdByTelegramRaw),
    createdByTelegramId: Number.isFinite(createdByTelegram)
      ? createdByTelegram
      : null
  });
  return c.json({
    bills: mapHistoryRows(rows, c.get("telegramUser"), c.get("authMode")),
  });
});

app.get("/api/groups/by-telegram-chat/:telegramChatId/history", (c) => {
  const telegramChatId = c.req.param("telegramChatId");
  const createdByTelegramRaw = c.req.query("createdByUserId");
  const createdByTelegram = createdByTelegramRaw
    ? Number(createdByTelegramRaw)
    : null;

  const group = db
    .query("SELECT id FROM groups WHERE telegram_chat_id = ?1")
    .get(telegramChatId) as { id: number } | null;

  if (!group) {
    return c.json({ bills: [] });
  }

  const rows = listVisibleGroupHistory(db, {
    groupId: group.id,
    viewer: c.get("telegramUser"),
    authMode: c.get("authMode"),
    createdByRequested: Boolean(createdByTelegramRaw),
    createdByTelegramId: Number.isFinite(createdByTelegram)
      ? createdByTelegram
      : null
  });

  return c.json({
    bills: mapHistoryRows(rows, c.get("telegramUser"), c.get("authMode")),
  });
});

/**
 * Stored group roster for Mini App add-members (pick from list).
 * Built from bot-visible users + Mini App openers; not a full Telegram member list.
 * Opening this endpoint upserts the authenticated initData user into the roster
 * and opportunistically backfills admins via Bot API when the roster is thin.
 */
app.get("/api/groups/by-telegram-chat/:telegramChatId/roster", async (c) => {
  const telegramChatId = c.req.param("telegramChatId")?.trim();
  if (!telegramChatId) {
    return c.json({ error: "missing_telegram_chat_id" }, 400);
  }

  const auth = authorizeRosterChatAccess({
    initData: c.get("initData"),
    telegramChatId
  });
  if (!auth.ok) {
    return c.json({ error: auth.error }, auth.status);
  }

  const groupId = groups.upsertGroup(telegramChatId, "Group");
  const authUser = c.get("telegramUser");
  if (authUser?.id != null) {
    roster.observeTelegramUser(groupId, {
      id: authUser.id,
      username: authUser.username,
      first_name: authUser.first_name,
      last_name: authUser.last_name,
      photo_url: authUser.photo_url
    });
  }

  let members = roster.listMembers(groupId);
  let group = groups.findByTelegramChatId(telegramChatId);
  let backfillError: string | undefined;
  const forceRefresh = c.req.query("refresh") === "1";
  const needsBackfill =
    forceRefresh ||
    members.length <= 1 ||
    group?.member_count == null;

  if (needsBackfill && env.TELEGRAM_BOT_TOKEN) {
    const last = rosterBackfillLastAt.get(telegramChatId) ?? 0;
    const due = forceRefresh || Date.now() - last >= rosterBackfillCooldownMs;
    if (due) {
      rosterBackfillLastAt.set(telegramChatId, Date.now());
      const result = await backfillRosterFromBotApi({
        botToken: env.TELEGRAM_BOT_TOKEN,
        telegramChatId,
        groupId,
        groups,
        roster,
        chatMemberCache
      });
      backfillError = result.error;
      if (result.error) {
        console.warn(
          "[roster] bot API backfill",
          telegramChatId,
          result.error
        );
      }
      members = roster.listMembers(groupId);
      group = groups.findByTelegramChatId(telegramChatId);
    }
  }

  const seenCount = members.length;
  const memberCount =
    group?.member_count != null && Number.isFinite(group.member_count)
      ? group.member_count
      : null;
  const unseenCount =
    memberCount != null ? Math.max(0, memberCount - seenCount) : null;
  const botIsAdmin = group?.bot_is_admin ?? null;

  return c.json({
    members: members.map((m) => ({
      tgUserId: m.tgUserId,
      name: m.name,
      username: m.username,
      photoUrl: m.photoUrl
    })),
    memberCount,
    seenCount,
    unseenCount,
    botIsAdmin,
    botUsername: env.TELEGRAM_BOT_USERNAME,
    backfillError: backfillError ?? null
  });
});

app.get("/api/bills/:billId/export.csv", (c) => {
  const billId = c.req.param("billId");
  const deniedExport = requireBillParticipant(c, billId);
  if (deniedExport) return deniedExport;
  const rows = db
    .query(
      `SELECT i.name, i.qty, i.unit_price_cents, i.total_price_cents
       FROM bill_items i
       WHERE i.bill_session_id = ?1`
    )
    .all(billId) as Array<{
    name: string;
    qty: number;
    unit_price_cents: number;
    total_price_cents: number;
  }>;

  const header = "name,qty,unit_price_cents,total_price_cents";
  const lines = rows.map((r) =>
    [r.name, r.qty, r.unit_price_cents, r.total_price_cents]
      .map((v) => `\"${String(v).replaceAll("\"", "\"\"")}\"`)
      .join(",")
  );

  return c.text([header, ...lines].join("\n"), 200, {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename=\"bill-${billId}.csv\"`
  });
});

app.post("/api/reminders/run", async (c) => {
  const pending = db
    .query(
      `SELECT s.id, s.bill_session_id, s.payer_user_id, s.payee_user_id, s.amount_cents,
              pu.telegram_user_id AS payer_tg,
              pe.telegram_user_id AS payee_tg,
              bs.title AS bill_title,
              bs.currency AS currency
       FROM settlements s
       JOIN users pu ON pu.id = s.payer_user_id
       JOIN users pe ON pe.id = s.payee_user_id
       JOIN bill_sessions bs ON bs.id = s.bill_session_id
       WHERE s.status = 'pending'`
    )
    .all() as Array<{
    id: string;
    bill_session_id: string;
    payer_user_id: number;
    payee_user_id: number;
    amount_cents: number;
    payer_tg: string;
    payee_tg: string;
    bill_title: string;
    currency: string;
  }>;

  let sent = 0;
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    return c.json({ error: "TELEGRAM_BOT_TOKEN required for reminders" }, 503);
  }

  for (const row of pending) {
    const amount = (row.amount_cents / 100).toFixed(2);
    const text =
      `Splitrr reminder: you still owe ${row.currency} ${amount} ` +
      `for “${row.bill_title}”. Mark paid in the Mini App when settled.`;

    const chatId = row.payer_tg;
    // Skip synthetic name: users
    if (!chatId || chatId.startsWith("name:") || chatId.startsWith("web-")) {
      db.query(
        `INSERT INTO activity_events (id, bill_session_id, event_type, payload_json)
         VALUES (?1, ?2, 'reminder_skipped', ?3)`
      ).run(
        randomUUID(),
        row.bill_session_id,
        JSON.stringify({ settlementId: row.id, reason: "non_telegram_user" })
      );
      continue;
    }

    try {
      const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text,
          disable_notification: false
        })
      });
      if (!res.ok) {
        const errText = await res.text();
        console.error("[reminder]", chatId, errText);
        db.query(
          `INSERT INTO activity_events (id, bill_session_id, event_type, payload_json)
           VALUES (?1, ?2, 'reminder_failed', ?3)`
        ).run(
          randomUUID(),
          row.bill_session_id,
          JSON.stringify({ settlementId: row.id, status: res.status })
        );
        continue;
      }
      sent += 1;
      db.query(
        `INSERT INTO activity_events (id, bill_session_id, event_type, payload_json)
         VALUES (?1, ?2, 'reminder_sent', ?3)`
      ).run(
        randomUUID(),
        row.bill_session_id,
        JSON.stringify({ settlementId: row.id, payer_tg: chatId })
      );
    } catch (err) {
      console.error("[reminder]", err);
    }
  }

  return c.json({ remindersQueued: pending.length, remindersSent: sent });
});

await storage.assertBucketAccess();
serve({ fetch: app.fetch, port: env.PORT });
console.log(`API listening on ${env.PORT}`);
