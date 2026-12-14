/**
 * Utility helpers for binary encoding, Telegram message splitting,
 * photo resolution selection, and prompt generation.
 */

const BASE64_CHUNK_SIZE = 8192;

/**
 * Convert an ArrayBuffer or Uint8Array to Base64 without spread syntax
 * to avoid call-stack overflows on large images in Cloudflare Workers.
 * @param {ArrayBuffer|Uint8Array} input
 * @returns {string}
 */
export function arrayBufferToBase64(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let binary = "";
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK_SIZE) {
    const chunk = bytes.subarray(i, i + BASE64_CHUNK_SIZE);
    binary += String.fromCharCode.apply(null, chunk);
  }
  return btoa(binary);
}

/**
 * Split long text into chunks under Telegram's 4,096-character limit,
 * preferring newline or whitespace boundaries.
 * @param {string} text
 * @param {number} [maxLength=4000]
 * @returns {string[]}
 */
export function splitTextForTelegram(text, maxLength = 4000) {
  const normalized = (text || "").trim();
  if (!normalized) return [];
  if (normalized.length <= maxLength) return [normalized];

  const chunks = [];
  let remaining = normalized;

  while (remaining.length > maxLength) {
    let splitAt = remaining.lastIndexOf("\n", maxLength);
    if (splitAt < maxLength * 0.4) {
      splitAt = remaining.lastIndexOf(" ", maxLength);
    }
    if (splitAt < maxLength * 0.4) {
      splitAt = maxLength;
    }

    chunks.push(remaining.slice(0, splitAt).trimEnd());
    remaining = remaining.slice(splitAt).trimStart();
  }

  if (remaining.length > 0) {
    chunks.push(remaining);
  }
  return chunks;
}

/**
 * Select the best Telegram PhotoSize entry.
 * If maxBytes is provided (e.g. 1 MB for OCR.space free tier), picks the largest
 * variant under maxBytes, or falls back to the smallest variant if all exceed it.
 * @param {Array<{file_id: string, file_size?: number, width: number, height: number}>} photos
 * @param {number} [maxBytes=Infinity]
 */
export function selectPhotoVariant(photos, maxBytes = Infinity) {
  if (!Array.isArray(photos) || photos.length === 0) return null;

  const sorted = [...photos].sort((a, b) => {
    const sizeA = a.file_size || a.width * a.height;
    const sizeB = b.file_size || b.width * b.height;
    return sizeA - sizeB;
  });

  if (!Number.isFinite(maxBytes)) {
    return sorted[sorted.length - 1];
  }

  const underLimit = sorted.filter((p) => !p.file_size || p.file_size <= maxBytes);
  if (underLimit.length > 0) {
    return underLimit[underLimit.length - 1];
  }
  return sorted[0];
}

/**
 * Parse a comma- or space-separated list of provider IDs, preserving order and deduplicating.
 * @param {string} raw
 * @param {string[]} validIds
 * @returns {string[]}
 */
export function parseProviderSequence(raw, validIds) {
  if (!raw || typeof raw !== "string") return [];
  const validSet = new Set(validIds);
  const seen = new Set();
  const result = [];

  for (const token of raw.split(/[\s,>]+/)) {
    const id = token.trim().toLowerCase();
    if (id && validSet.has(id) && !seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  return result;
}

/**
 * Mask an API key for safe display in Telegram messages.
 * @param {string|undefined} key
 * @returns {string}
 */
export function maskKey(key) {
  if (!key) return "not set";
  if (key.length <= 8) return "****";
  return `${key.slice(0, 4)}...${key.slice(-4)}`;
}

/**
 * Build a Vision LLM prompt based on an optional user caption.
 * @param {string} [caption]
 * @returns {string}
 */
export function buildOcrPrompt(caption = "") {
  const clean = caption.trim();
  const lower = clean.toLowerCase();

  if (!clean || lower === "ocr" || lower === "/ai") {
    return (
      "Extract all visible text from this image accurately, preserving line breaks, " +
      "lists, and structure. Return ONLY the extracted text without commentary or markdown wrappers."
    );
  }
  if (lower.includes("markdown") || lower === "md") {
    return (
      "Extract all text from this image and format it cleanly as Markdown " +
      "(headings, bullet lists, tables where appropriate). Return only the Markdown."
    );
  }
  if (lower.includes("table") || lower === "csv") {
    return (
      "Extract the tabular data from this image as a clean Markdown table " +
      "(or CSV if requested). Preserve all numbers and labels accurately."
    );
  }
  if (lower.includes("code")) {
    return (
      "Extract the source code from this image accurately, preserving indentation " +
      "and syntax. Wrap it in a fenced code block."
    );
  }
  if (lower.includes("summary") || lower.includes("summarize")) {
    return (
      "Extract the text from this image and provide a concise, bulleted summary " +
      "of its key points."
    );
  }
  if (lower.includes("fix")) {
    return (
      "Extract all text from this image, fixing obvious OCR/spelling errors and " +
      "formatting it cleanly. Return only the cleaned text."
    );
  }

  return (
    `Extract the text from this image and follow this user instruction: "${clean}". ` +
    "Be accurate and concise."
  );
}

/**
 * Check if a Telegram user ID is permitted to use the bot.
 * @param {number|string} userId
 * @param {object} env
 * @returns {boolean}
 */
export function isUserAllowed(userId, env) {
  const raw = env?.ALLOWED_USER_IDS;
  if (!raw || !raw.trim()) return true;
  const allowed = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (allowed.length === 0) return true;
  return allowed.includes(String(userId));
}
