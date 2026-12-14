/**
 * Per-user state storage (Cloudflare KV with in-memory fallback for local dev/testing).
 * Stores each user's chosen OCR provider/fallback sequence, their own API keys,
 * pending interactive prompts, and temporary last-OCR text for inline actions.
 */

const memoryStore = new Map();

function getTodayUtc() {
  return new Date().toISOString().slice(0, 10);
}

function getMonthUtc() {
  return new Date().toISOString().slice(0, 7);
}

function getKv(env) {
  return env?.OCR_TG_BOT_KV || env?.BOT_KV || null;
}

/**
 * Read a JSON value from KV (if bound) or in-memory Map.
 * @param {object} env
 * @param {string} key
 */
async function getJson(env, key) {
  const kv = getKv(env);
  if (kv) {
    const raw = await kv.get(key);
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  const entry = memoryStore.get(key);
  if (!entry) return null;
  if (entry.expiresAt && Date.now() > entry.expiresAt) {
    memoryStore.delete(key);
    return null;
  }
  return entry.value;
}

/**
 * Write a JSON value to KV (if bound) or in-memory Map.
 * @param {object} env
 * @param {string} key
 * @param {unknown} value
 * @param {number} [ttlSeconds]
 */
async function putJson(env, key, value, ttlSeconds) {
  const kv = getKv(env);
  if (kv) {
    const opts = ttlSeconds ? { expirationTtl: ttlSeconds } : undefined;
    await kv.put(key, JSON.stringify(value), opts);
    return;
  }
  memoryStore.set(key, {
    value,
    expiresAt: ttlSeconds ? Date.now() + ttlSeconds * 1000 : null,
  });
}

/**
 * @param {object} env
 * @returns {boolean}
 */
export function hasPersistentStorage(env) {
  return Boolean(getKv(env));
}

/**
 * Get a user's settings object.
 * @param {object} env
 * @param {number|string} userId
 */
export async function getUserSettings(env, userId) {
  const data = await getJson(env, `user:${userId}`);
  return {
    sequence: Array.isArray(data?.sequence) ? data.sequence : null,
    keys: data?.keys && typeof data.keys === "object" ? data.keys : {},
    groqModel: typeof data?.groqModel === "string" ? data.groqModel : null,
    pendingAction: data?.pendingAction || null,
  };
}

/**
 * Merge and save partial user settings.
 * @param {object} env
 * @param {number|string} userId
 * @param {object} patch
 */
export async function updateUserSettings(env, userId, patch) {
  const current = await getUserSettings(env, userId);
  const next = {
    ...current,
    ...patch,
    keys: {
      ...current.keys,
      ...(patch.keys || {}),
    },
  };
  await putJson(env, `user:${userId}`, next);
  return next;
}

/**
 * Mark a provider as rate-limited (429) for the rest of the UTC day.
 * @param {object} env
 * @param {string} providerId
 * @param {string} scope - e.g. "shared" or `user:${userId}`
 */
export async function markProviderRateLimited(env, providerId, scope) {
  const key = `cooldown:${getTodayUtc()}:${scope}:${providerId}`;
  await putJson(env, key, { limited: true, at: Date.now() }, 86400);
}

/**
 * Check if a provider is currently in daily 429 cooldown.
 * @param {object} env
 * @param {string} providerId
 * @param {string} scope
 * @returns {Promise<boolean>}
 */
export async function isProviderRateLimited(env, providerId, scope) {
  const key = `cooldown:${getTodayUtc()}:${scope}:${providerId}`;
  const val = await getJson(env, key);
  return Boolean(val?.limited);
}

/**
 * Store the last extracted text for a chat message so inline buttons
 * ("Clean up with AI", "Translate", "Send as .txt") can act on it.
 * Expires after 1 hour.
 * @param {object} env
 * @param {number|string} chatId
 * @param {string} text
 * @param {string} providerId
 */
export async function saveLastResult(env, chatId, text, providerId) {
  await putJson(env, `last:${chatId}`, { text, providerId, at: Date.now() }, 3600);
}

/**
 * Retrieve the last extracted text for a chat.
 * @param {object} env
 * @param {number|string} chatId
 */
export async function getLastResult(env, chatId) {
  return getJson(env, `last:${chatId}`);
}

/**
 * Store extracted text keyed by bot message ID so the user can reply to any
 * OCR message and ask Groq AI to edit/transform it (expires after 7 days).
 */
export async function saveMessageOcrText(env, chatId, messageId, text) {
  if (!messageId || !text) return;
  await putJson(env, `msg:${chatId}:${messageId}`, { text }, 604800);
}

/**
 * Retrieve stored OCR text for a specific bot message ID.
 */
export async function getMessageOcrText(env, chatId, messageId) {
  if (!messageId) return null;
  const data = await getJson(env, `msg:${chatId}:${messageId}`);
  return data?.text || null;
}

/**
 * Get today's and this month's per-user usage counts.
 * @param {object} env
 * @param {number|string} userId
 */
export async function getUserUsage(env, userId) {
  const dailyKey = `usage:${getTodayUtc()}:${userId}`;
  const monthlyKey = `monthly_usage:${getMonthUtc()}:${userId}`;
  const [daily, monthly] = await Promise.all([
    getJson(env, dailyKey),
    getJson(env, monthlyKey),
  ]);
  return {
    freeCount: daily?.freeCount || 0,
    byProvider: daily?.byProvider && typeof daily.byProvider === "object" ? daily.byProvider : {},
    monthlyByProvider:
      monthly?.byProvider && typeof monthly.byProvider === "object" ? monthly.byProvider : {},
  };
}

/**
 * Increment today's and this month's usage count for a user.
 * @param {object} env
 * @param {number|string} userId
 * @param {string} providerId
 * @param {"user"|"shared"|"builtin"|"none"} keySource
 */
export async function incrementUserUsage(env, userId, providerId, keySource) {
  const dailyKey = `usage:${getTodayUtc()}:${userId}`;
  const monthlyKey = `monthly_usage:${getMonthUtc()}:${userId}`;
  const current = await getUserUsage(env, userId);
  const isFreeTier = keySource === "builtin" || keySource === "shared";

  const nextDaily = {
    freeCount: current.freeCount + (isFreeTier ? 1 : 0),
    byProvider: {
      ...current.byProvider,
      [providerId]: (current.byProvider[providerId] || 0) + 1,
    },
  };

  const nextMonthly = {
    byProvider: {
      ...current.monthlyByProvider,
      [providerId]: (current.monthlyByProvider[providerId] || 0) + 1,
    },
  };

  await Promise.all([
    putJson(env, dailyKey, nextDaily, 172800), // 48 hours
    putJson(env, monthlyKey, nextMonthly, 3024000), // 35 days
  ]);

  return { ...nextDaily, monthlyByProvider: nextMonthly.byProvider };
}

/**
 * Clear in-memory store (used in tests).
 */
export function _clearMemoryStore() {
  memoryStore.clear();
}
