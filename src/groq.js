/**
 * Groq AI client for post-OCR tasks (reply-to-edit, clean up, translate, caption formatting)
 * and live model discovery.
 */

const GROQ_CHAT_URL = "https://api.groq.com/openai/v1/chat/completions";
const GROQ_MODELS_URL = "https://api.groq.com/openai/v1/models";
export const DEFAULT_GROQ_MODEL = "openai/gpt-oss-20b";

export const groqConfig = {
  id: "groq",
  name: "Groq AI",
  requiresKey: true,
  secretEnvVar: "GROQ_API_KEY",
  description: "Ultra-fast LLM for reply-to-edit, cleanup, translation & caption formatting.",
  keyGuide: [
    "How to get a free Groq API key:",
    "1. Visit https://console.groq.com/keys",
    "2. Sign in (Google/GitHub) and click 'Create API Key'.",
    "3. Copy the key (starts with `gsk_...`).",
    "4. Send `/setkey groq YOUR_API_KEY` here.",
  ].join("\n"),
};

/**
 * Run a text transformation on extracted OCR text using Groq.
 * @param {object} params
 * @param {string} params.text - Extracted OCR text
 * @param {string} params.instruction - User instruction or preset prompt
 * @param {string} params.apiKey - Groq API key
 * @param {object} [params.userSettings]
 * @param {object} [params.env]
 */
export async function processTextWithGroq({ text, instruction, apiKey, userSettings, env }) {
  const model = userSettings?.groqModel || env?.GROQ_MODEL || DEFAULT_GROQ_MODEL;

  const res = await fetch(GROQ_CHAT_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: [
        {
          role: "system",
          content:
            "You are a precise text assistant helping a user with OCR-extracted text. " +
            "Follow the user's instruction directly and return only the requested output without unnecessary chatter.",
        },
        {
          role: "user",
          content: `Instruction: ${instruction}\n\nExtracted Text:\n---\n${text}`,
        },
      ],
      temperature: 0.2,
    }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    const err = new Error(`Groq API error (${res.status}): ${body.slice(0, 180)}`);
    err.status = res.status;
    if (
      res.status === 404 ||
      body.includes("model_not_found") ||
      body.includes("does not exist")
    ) {
      err.isModelError = true;
    }
    throw err;
  }

  const data = await res.json();
  return {
    text: String(data?.choices?.[0]?.message?.content || "").trim(),
    model,
  };
}

/**
 * Fetch available chat models from Groq's live API.
 * @param {string} apiKey
 * @returns {Promise<Array<{id: string, displayName: string}>>}
 */
export async function fetchGroqModels(apiKey) {
  const res = await fetch(GROQ_MODELS_URL, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Failed to fetch Groq models (${res.status}): ${body.slice(0, 150)}`);
  }

  const data = await res.json();
  const models = Array.isArray(data?.data) ? data.data : [];

  return models
    .filter((m) => {
      const id = (m.id || "").toLowerCase();
      return (
        m.active !== false &&
        !id.includes("whisper") &&
        !id.includes("tts") &&
        !id.includes("guard") &&
        !id.includes("prompt-guard")
      );
    })
    .map((m) => ({
      id: m.id,
      displayName: m.id,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}
