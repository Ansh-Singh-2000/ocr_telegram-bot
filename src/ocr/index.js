import { workersAiProvider } from "./workersAi.js";
import { ocrspaceProvider } from "./ocrspace.js";
import { llamaparseProvider } from "./llamaparse.js";
import { groqConfig } from "../groq.js";
import { parseProviderSequence } from "../utils.js";
import {
  isProviderRateLimited,
  markProviderRateLimited,
  getUserUsage,
  incrementUserUsage,
} from "../storage.js";

/**
 * Registry of all supported OCR providers.
 * Actual execution order is always determined by the user's chosen sequence
 * (or DEFAULT_OCR_SEQUENCE).
 */
export const PROVIDERS = {
  workers_ai: workersAiProvider,
  ocrspace: ocrspaceProvider,
  llamaparse: llamaparseProvider,
};

/**
 * All services that accept a user-supplied API key (/keys, /setkey, /clearkey).
 * Includes OCR providers that require keys plus Groq AI for post-OCR tasks.
 */
export const KEY_PROVIDERS = {
  ocrspace: ocrspaceProvider,
  groq: groqConfig,
  llamaparse: llamaparseProvider,
};

export const VALID_PROVIDER_IDS = Object.keys(PROVIDERS);

/**
 * Resolve the active OCR provider sequence for a user.
 * User's own selection always takes priority over env.DEFAULT_OCR_SEQUENCE.
 * @param {object} userSettings
 * @param {object} env
 * @returns {string[]}
 */
export function resolveUserSequence(userSettings, env) {
  if (Array.isArray(userSettings?.sequence) && userSettings.sequence.length > 0) {
    const valid = userSettings.sequence.filter((id) => Boolean(PROVIDERS[id]));
    if (valid.length > 0) return valid;
  }

  const fromEnv = parseProviderSequence(
    env?.DEFAULT_OCR_SEQUENCE || "workers_ai,ocrspace",
    VALID_PROVIDER_IDS
  );
  return fromEnv.length > 0 ? fromEnv : ["workers_ai", "ocrspace"];
}

/**
 * Resolve the API key to use for an OCR or AI provider.
 * User's own key (/setkey) takes priority over shared Worker secrets.
 * @param {string} providerId
 * @param {object} userSettings
 * @param {object} env
 * @returns {{ key: string|null, source: "user"|"shared"|"none"|"builtin" }}
 */
export function resolveApiKey(providerId, userSettings, env) {
  const provider = PROVIDERS[providerId] || KEY_PROVIDERS[providerId];
  if (!provider) return { key: null, source: "none" };
  if (!provider.requiresKey) {
    return { key: null, source: env?.AI ? "builtin" : "none" };
  }

  const userKey = userSettings?.keys?.[providerId];
  if (userKey && userKey.trim()) {
    return { key: userKey.trim(), source: "user" };
  }

  const allowShared = String(env?.ALLOW_SHARED_KEYS ?? "true").toLowerCase() !== "false";
  if (allowShared && provider.secretEnvVar && env?.[provider.secretEnvVar]) {
    return { key: String(env[provider.secretEnvVar]).trim(), source: "shared" };
  }

  return { key: null, source: "none" };
}

/**
 * Execute OCR across the user-configured provider sequence.
 * Never uses a hardcoded fallback order — strictly follows `sequence`.
 *
 * @param {object} params
 * @param {string[]} params.sequence
 * @param {number|string} params.userId
 * @param {object} params.userSettings
 * @param {Function} params.getImage - async (preference: "full"|"under1mb") => { buffer, contentType }
 * @param {Function} params.getUrl - async (preference: "full"|"under1mb") => { fileUrl, fileSize }
 * @param {string} [params.caption]
 * @param {object} params.env
 */
export async function runOcrPipeline({
  sequence,
  userId,
  userSettings,
  getImage,
  getUrl,
  caption = "",
  env,
}) {
  const attempts = [];
  const freeDailyLimit = Number(env?.FREE_DAILY_LIMIT ?? 3);
  const usage = await getUserUsage(env, userId);

  for (const providerId of sequence) {
    const provider = PROVIDERS[providerId];
    if (!provider) continue;

    const { key, source } = resolveApiKey(providerId, userSettings, env);
    if (provider.requiresKey && !key) {
      attempts.push({
        providerId,
        name: provider.name,
        status: "skipped",
        reason: "No API key configured (use /setkey)",
      });
      continue;
    }

    if (providerId === "workers_ai" && !env?.AI) {
      attempts.push({
        providerId,
        name: provider.name,
        status: "skipped",
        reason: "Workers AI binding not enabled",
      });
      continue;
    }

    if (
      (source === "builtin" || source === "shared") &&
      freeDailyLimit > 0 &&
      usage.freeCount >= freeDailyLimit
    ) {
      attempts.push({
        providerId,
        name: provider.name,
        status: "skipped",
        reason: `Daily free limit reached (${usage.freeCount}/${freeDailyLimit}). Add your own key via /keys`,
      });
      continue;
    }

    const cooldownScope = source === "user" ? `user:${userId}` : "shared";
    if (await isProviderRateLimited(env, providerId, cooldownScope)) {
      attempts.push({
        providerId,
        name: provider.name,
        status: "skipped",
        reason: "Daily quota reached (429 cooldown)",
      });
      continue;
    }

    try {
      const result = await provider.run({
        getImage,
        getUrl,
        caption,
        apiKey: key,
        userSettings,
        env,
      });

      const text = (result?.text || "").trim();
      if (text) {
        await incrementUserUsage(env, userId, providerId, source);
        attempts.push({ providerId, name: provider.name, status: "success" });
        return {
          text,
          providerId,
          providerName: provider.name,
          keySource: source,
          attempts,
        };
      }

      attempts.push({
        providerId,
        name: provider.name,
        status: "empty",
        reason: "No readable text detected",
      });
    } catch (err) {
      const status = err?.status || 500;
      if (status === 429) {
        await markProviderRateLimited(env, providerId, cooldownScope);
      }
      attempts.push({
        providerId,
        name: provider.name,
        status: "error",
        httpStatus: status,
        needsLicenseAgreement: Boolean(err?.needsLicenseAgreement),
        reason: err?.message || "Unknown error",
      });
    }
  }

  return {
    text: "",
    providerId: null,
    providerName: null,
    attempts,
  };
}
