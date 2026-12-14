import test from "node:test";
import assert from "node:assert/strict";

import {
  arrayBufferToBase64,
  splitTextForTelegram,
  selectPhotoVariant,
  parseProviderSequence,
  maskKey,
  isUserAllowed,
} from "../src/utils.js";
import {
  getUserSettings,
  updateUserSettings,
  incrementUserUsage,
  getUserUsage,
  _clearMemoryStore,
} from "../src/storage.js";
import {
  VALID_PROVIDER_IDS,
  resolveUserSequence,
  resolveApiKey,
  runOcrPipeline,
} from "../src/ocr/index.js";
import worker from "../src/index.js";

test("arrayBufferToBase64 handles large buffers without stack overflow", () => {
  const bytes = new Uint8Array(250_000);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 256;
  const b64 = arrayBufferToBase64(bytes);
  assert.equal(typeof b64, "string");
  assert.equal(b64.length, Math.ceil(bytes.length / 3) * 4);
});

test("splitTextForTelegram splits long text under maxLength", () => {
  const longText = Array.from({ length: 120 }, (_, i) => `Line ${i}: hello world`).join("\n");
  const chunks = splitTextForTelegram(longText, 300);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 300);
  }
});

test("selectPhotoVariant picks largest under 1MB when capped, or largest overall", () => {
  const photos = [
    { file_id: "small", width: 320, height: 240, file_size: 40_000 },
    { file_id: "med", width: 800, height: 600, file_size: 450_000 },
    { file_id: "huge", width: 2048, height: 1536, file_size: 2_500_000 },
  ];
  assert.equal(selectPhotoVariant(photos, 1024 * 1024).file_id, "med");
  assert.equal(selectPhotoVariant(photos, Infinity).file_id, "huge");
});

test("parseProviderSequence deduplicates and filters invalid IDs", () => {
  const parsed = parseProviderSequence("llamaparse, invalid, ocrspace, llamaparse", VALID_PROVIDER_IDS);
  assert.deepEqual(parsed, ["llamaparse", "ocrspace"]);
});

test("maskKey hides middle characters", () => {
  assert.equal(maskKey("AIzaSyDummyKey1234"), "AIza...1234");
  assert.equal(maskKey(undefined), "not set");
});

test("isUserAllowed enforces ALLOWED_USER_IDS when set", () => {
  assert.equal(isUserAllowed(111, {}), true);
  assert.equal(isUserAllowed(111, { ALLOWED_USER_IDS: "111, 222" }), true);
  assert.equal(isUserAllowed(333, { ALLOWED_USER_IDS: "111, 222" }), false);
});

test("resolveUserSequence & resolveApiKey prioritize user choices over env defaults", async () => {
  _clearMemoryStore();
  const env = {
    DEFAULT_OCR_SEQUENCE: "workers_ai,ocrspace",
    GROQ_API_KEY: "shared_groq_key",
    ALLOW_SHARED_KEYS: "true",
  };

  await updateUserSettings(env, 42, {
    sequence: ["ocrspace", "workers_ai"],
    keys: { groq: "user_groq_key" },
  });

  const settings = await getUserSettings(env, 42);
  assert.deepEqual(resolveUserSequence(settings, env), ["ocrspace", "workers_ai"]);
  assert.deepEqual(resolveApiKey("groq", settings, env), {
    key: "user_groq_key",
    source: "user",
  });

  // When ALLOW_SHARED_KEYS is false, shared key is not used
  const strictEnv = { ...env, ALLOW_SHARED_KEYS: "false" };
  assert.deepEqual(resolveApiKey("ocrspace", settings, strictEnv), {
    key: null,
    source: "none",
  });
});

test("runOcrPipeline respects user sequence and skips providers without keys", async () => {
  _clearMemoryStore();
  const env = {}; // no shared keys, no AI binding
  const userSettings = { sequence: ["workers_ai", "ocrspace"], keys: {} };

  const res = await runOcrPipeline({
    sequence: userSettings.sequence,
    userId: 99,
    userSettings,
    getImage: async () => ({ buffer: new ArrayBuffer(8), contentType: "image/jpeg" }),
    getUrl: async () => ({ fileUrl: "https://example.com/a.jpg", fileSize: 100 }),
    env,
  });

  assert.equal(res.text, "");
  assert.equal(res.attempts.length, 2);
  assert.equal(res.attempts[0].status, "skipped");
  assert.equal(res.attempts[1].status, "skipped");
});

test("Worker fetch rejects invalid webhook secret and returns 200 immediately on valid POST", async () => {
  const env = { TELEGRAM_WEBHOOK_SECRET: "top_secret" };
  const ctx = {
    promises: [],
    waitUntil(p) {
      this.promises.push(p);
    },
  };

  const badReq = new Request("https://worker.example/", {
    method: "POST",
    headers: { "X-Telegram-Bot-Api-Secret-Token": "wrong" },
    body: JSON.stringify({ update_id: 1 }),
  });
  const badRes = await worker.fetch(badReq, env, ctx);
  assert.equal(badRes.status, 401);

  const okReq = new Request("https://worker.example/", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Telegram-Bot-Api-Secret-Token": "top_secret",
    },
    body: JSON.stringify({ update_id: 2 }),
  });
  const okRes = await worker.fetch(okReq, env, ctx);
  assert.equal(okRes.status, 200);
  assert.equal(await okRes.text(), "OK");
  await Promise.all(ctx.promises);
});

test("FREE_DAILY_LIMIT blocks built-in/shared usage once reached", async () => {
  _clearMemoryStore();
  const env = {
    FREE_DAILY_LIMIT: "2",
    AI: {
      async run() {
        return { response: "hello" };
      },
    },
  };
  const userSettings = { sequence: ["workers_ai"], keys: {} };

  await incrementUserUsage(env, 77, "workers_ai", "builtin");
  await incrementUserUsage(env, 77, "workers_ai", "builtin");

  const res = await runOcrPipeline({
    sequence: userSettings.sequence,
    userId: 77,
    userSettings,
    getImage: async () => ({ buffer: new ArrayBuffer(8), contentType: "image/jpeg" }),
    getUrl: async () => ({ fileUrl: "https://example.com/a.jpg", fileSize: 100 }),
    env,
  });

  assert.equal(res.text, "");
  assert.equal(res.attempts[0].status, "skipped");
  assert.ok(res.attempts[0].reason.includes("Daily free limit reached (2/2)"));
});

test("incrementUserUsage tracks both daily and monthly counts including groq", async () => {
  _clearMemoryStore();
  const env = {};
  await incrementUserUsage(env, 88, "ocrspace", "user");
  await incrementUserUsage(env, 88, "groq", "user");
  await incrementUserUsage(env, 88, "groq", "user");

  const usage = await getUserUsage(env, 88);
  assert.equal(usage.freeCount, 0); // user keys don't count toward freeCount
  assert.equal(usage.byProvider.ocrspace, 1);
  assert.equal(usage.byProvider.groq, 2);
  assert.equal(usage.monthlyByProvider.ocrspace, 1);
  assert.equal(usage.monthlyByProvider.groq, 2);
});
