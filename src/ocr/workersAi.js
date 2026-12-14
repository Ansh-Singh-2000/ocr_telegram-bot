import { arrayBufferToBase64, buildOcrPrompt } from "../utils.js";

const DEFAULT_MODEL = "@cf/meta/llama-3.2-11b-vision-instruct";

export const workersAiProvider = {
  id: "workers_ai",
  name: "Cloudflare Workers AI",
  requiresKey: false,
  secretEnvVar: null,
  description: "Built-in Cloudflare AI vision model (no external API key needed).",
  keyGuide:
    "No API key is required! Cloudflare Workers AI uses the `[ai]` binding in `wrangler.toml` " +
    "(10,000 free Neurons/day on Cloudflare's free plan).",

  /**
   * Run OCR using Cloudflare Workers AI binding.
   */
  async run({ getImage, caption, env }) {
    if (!env?.AI || typeof env.AI.run !== "function") {
      const err = new Error("Cloudflare Workers AI binding (env.AI) is not configured.");
      err.status = 503;
      throw err;
    }

    const model = env.WORKERS_AI_MODEL || DEFAULT_MODEL;
    const prompt = buildOcrPrompt(caption);
    const { buffer, contentType } = await getImage("full");
    const base64 = arrayBufferToBase64(buffer);

    let result;
    try {
      result = await env.AI.run(model, {
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: prompt },
              {
                type: "image_url",
                image_url: { url: `data:${contentType};base64,${base64}` },
              },
            ],
          },
        ],
        max_tokens: 2048,
      });
    } catch (err) {
      const msg = err?.message || String(err);
      if (msg.includes("5016") || msg.includes("submit the prompt 'agree'")) {
        const licenseErr = new Error(
          `Model ${model} requires one-time license acceptance. Tap 'Accept Workers AI License' or send /agree.`
        );
        licenseErr.status = 403;
        licenseErr.needsLicenseAgreement = true;
        throw licenseErr;
      }
      throw err;
    }

    const text =
      result?.response ||
      result?.choices?.[0]?.message?.content ||
      (typeof result === "string" ? result : "");

    return { text: String(text || "").trim() };
  },
};
