import { arrayBufferToBase64 } from "../utils.js";

const OCR_SPACE_ENDPOINT = "https://api.ocr.space/parse/image";

export const ocrspaceProvider = {
  id: "ocrspace",
  name: "OCR.space",
  requiresKey: true,
  secretEnvVar: "OCR_SPACE_API_KEY",
  description: "Fast dedicated OCR API (25,000 free requests/month, 1 MB image limit).",
  keyGuide: [
    "How to get a free OCR.space API key:",
    "1. Visit https://ocr.space/ocrapi/freekey",
    "2. Enter your email address and complete the form.",
    "3. Check your inbox for your free API key (25,000 requests/month).",
    "4. Send `/setkey ocrspace YOUR_API_KEY` here.",
  ].join("\n"),

  /**
   * Run OCR via OCR.space REST API.
   * Prefers passing Telegram's file URL directly when under 1 MB to save CPU/bandwidth.
   */
  async run({ getImage, getUrl, apiKey }) {
    if (!apiKey) {
      const err = new Error("OCR.space API key is missing.");
      err.status = 401;
      throw err;
    }

    const form = new FormData();
    form.append("OCREngine", "2");
    form.append("isOverlayRequired", "false");
    form.append("detectOrientation", "true");
    form.append("scale", "true");

    const urlInfo = getUrl ? await getUrl("under1mb") : null;
    if (urlInfo?.fileUrl && (!urlInfo.fileSize || urlInfo.fileSize <= 1024 * 1024)) {
      form.append("url", urlInfo.fileUrl);
    } else {
      const { buffer, contentType } = await getImage("under1mb");
      if (buffer.byteLength > 1024 * 1024) {
        const err = new Error("Image exceeds OCR.space 1 MB free-tier file size limit.");
        err.status = 413;
        throw err;
      }
      const base64 = arrayBufferToBase64(buffer);
      form.append("base64Image", `data:${contentType};base64,${base64}`);
    }

    const res = await fetch(OCR_SPACE_ENDPOINT, {
      method: "POST",
      headers: { apikey: apiKey },
      body: form,
    });

    if (res.status === 429) {
      const err = new Error("OCR.space rate limit (429) reached.");
      err.status = 429;
      throw err;
    }
    if (res.status === 401 || res.status === 403) {
      const err = new Error("Invalid OCR.space API key.");
      err.status = res.status;
      throw err;
    }

    const data = await res.json();
    if (data.IsErroredOnProcessing) {
      const msg = Array.isArray(data.ErrorMessage)
        ? data.ErrorMessage.join("; ")
        : String(data.ErrorMessage || "OCR.space processing error");
      const err = new Error(msg);
      err.status = msg.toLowerCase().includes("limit") ? 429 : 502;
      throw err;
    }

    const text = (data.ParsedResults || [])
      .map((r) => r.ParsedText || "")
      .join("\n")
      .trim();

    return { text };
  },
};
