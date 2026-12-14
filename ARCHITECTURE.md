# Architecture & Working Guide

This document explains how the **Serverless Telegram OCR Bot** works under the hood and why it is designed around **Cloudflare Workers** constraints.

---

## 1. High-Level Request Flow

```text
Telegram User
   │  (Photo / Document / Command / Reply-to-OCR)
   ▼
Telegram Bot API ──POST /──▶ Cloudflare Worker (src/index.js)
                                 │
                                 ├─ 1. Verify X-Telegram-Bot-Api-Secret-Token
                                 ├─ 2. Return HTTP 200 OK immediately
                                 └─ 3. ctx.waitUntil(handleUpdate(...))
                                          │
                                          ├─ Commands (/start, /provider, /keys, /model, /usage)
                                          ├─ Reply-to-Edit ──▶ Groq AI (src/groq.js)
                                          └─ Image OCR ──────▶ Orchestrator (src/ocr/index.js)
                                                                  │
                                                                  ├─ workers_ai (env.AI)
                                                                  ├─ ocrspace (api.ocr.space)
                                                                  └─ llamaparse (cloud.llamaindex.ai)
```

### Why `200 OK` + `ctx.waitUntil()`?
Telegram retries webhook deliveries if it doesn't receive a `200 OK` within a few seconds. By returning `200 OK` immediately and running OCR + Telegram replies inside `ctx.waitUntil()`, the Worker avoids duplicate retries and gains up to **30 seconds** of background execution time.

### Why Zero Local OCR (No WASM/Tesseract)?
Cloudflare Workers Free Tier enforces a **10 ms CPU time limit** per request. Network I/O (`fetch`) does not count toward CPU time, so all OCR and AI work is offloaded to external HTTP APIs or Cloudflare Workers AI (`env.AI`), and Base64 encoding in [src/utils.js](src/utils.js) uses 8 KB chunks to avoid stack overflows.

---

## 2. Storage & Persistence (`src/storage.js`)

The bot uses **Cloudflare KV (`BOT_KV`)** in production, with an automatic in-memory `Map` fallback for local testing when `BOT_KV` is not bound.

| KV Key Pattern | Purpose | TTL |
| :--- | :--- | :--- |
| `user:<userId>` | User's OCR sequence, personal API keys, preferred Groq model, pending input state | Permanent |
| `usage:<YYYY-MM-DD>:<userId>` | Daily free-tier count (`freeCount`) & daily per-service counts | 48 hours |
| `monthly_usage:<YYYY-MM>:<userId>` | Monthly per-service counts (helps track monthly quotas like OCR.space 25k/mo) | 35 days |
| `cooldown:<YYYY-MM-DD>:<scope>:<provider>` | Tracks `429` rate-limit cooldowns for the rest of the UTC day | 24 hours |
| `last:<chatId>` | Last extracted text for inline buttons (*Clean up*, *Translate*, *.txt*) | 1 hour |
| `msg:<chatId>:<messageId>` | Extracted text per bot message ID so **Reply-to-Edit** works on any OCR message | 7 days |

> **Important:** In production, make sure you create a Cloudflare KV namespace and bind it as **`BOT_KV`** in your Worker's **Settings → Bindings** (or uncomment `[[kv_namespaces]]` in `wrangler.toml`). Without `BOT_KV`, settings and usage only live in the temporary Worker isolate memory.

---

## 3. User-Configurable OCR Pipeline (`src/ocr/index.js`)

- **No Hardcoded Order:** Each user's `sequence` (set via `/provider` or `/sequence`) is executed in their exact chosen order.
- **Key Priority:** User-supplied keys (`/setkey`) always take precedence over shared Worker secrets (`OCR_SPACE_API_KEY`, `GROQ_API_KEY`, `LLAMAPARSE_API_KEY`).
- **Free-Tier Guard (`FREE_DAILY_LIMIT`):** Requests using built-in `workers_ai` or shared bot keys increment `freeCount` and stop once `FREE_DAILY_LIMIT` (default `3`/day) is reached. Requests using a user's own key bypass this limit.
- **Lazy Image Fetching:** `getUrl()` and `getImage()` cache Telegram's `getFile` and downloaded bytes per request. OCR.space receives Telegram's file URL directly when under 1 MB to save bandwidth and CPU.

---

## 4. Groq AI Post-Processing (`src/groq.js`)

Groq AI powers:
1. **Reply-to-Edit:** Replying to any OCR message from the bot sends that message's stored text + your instruction to Groq and returns the edited result.
2. **Image Captions:** When an image is sent with a caption (e.g., `markdown`, `table`, `translate to Hindi`), OCR extracts the text and Groq transforms it.
3. **Inline Buttons:** *Clean up with AI* and *Translate to English*.
4. **Live Model Picker (`/model`):** Queries `GET https://api.groq.com/openai/v1/models` so users can switch models anytime (default: `openai/gpt-oss-20b`). If a model returns `404`, the bot offers a one-tap button to open `/model`.
