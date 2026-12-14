# Project Specification: Serverless Telegram OCR Bot (Cloudflare Workers)

## 1. Project Overview
Build a zero-maintenance, serverless Telegram bot hosted on **Cloudflare Workers** that performs Optical Character Recognition (OCR) on images sent by users. Because it runs on Cloudflare Workers via Telegram Webhooks, there is no server to keep warm, ping, or pay for.

To prevent free-tier quota exhaustion (such as Google AI Studio's strict RPM/RPD caps), the bot should use a **resilient multi-provider OCR strategy** (primary fast/high-quota OCR with smart AI fallback) rather than relying on a single rate-limited API.

---

## 2. Core Technical Constraints & Cloudflare Guardrails
Any AI implementing this project **must** respect the following Cloudflare Workers Free Tier architecture rules:

1. **Webhook-Only Architecture:** Never use `getUpdates` long-polling. The Worker must expose a `POST` endpoint registered with Telegram's `setWebhook` API.
2. **Immediate `200 OK` + `ctx.waitUntil()`:** Telegram retries webhook deliveries if it does not receive an HTTP `200` response quickly. The Worker must return `new Response("OK", { status: 200 })` immediately and wrap all image-fetching, OCR API calls, and Telegram reply logic inside `ctx.waitUntil(...)` (which grants up to 30 seconds of background execution).
3. **Zero Local CPU-Heavy OCR:** Do **not** bundle `tesseract.js` or WebAssembly OCR engines inside the Worker. Cloudflare's free tier enforces a strict **10 ms CPU time limit** per invocation. Network I/O (`fetch`) does not count toward CPU time, so all OCR must be offloaded to external HTTP APIs or Cloudflare Workers AI bindings.
4. **Memory-Safe Binary Handling:** Avoid `String.fromCharCode(...largeUint8Array)` spread syntax, which causes call-stack overflows on large images. Use chunked conversion when encoding buffers to Base64.

---

## 3. Recommended OCR Provider Waterfall (Free-Tier Resilient)
Implement a modular OCR adapter layer (`src/ocr/`) that supports automatic fallback if the primary provider hits a `429` rate limit, times out, or returns empty text:

1. **Tier 1 (High-Quota / Zero-Key Primary):**
   - **Cloudflare Workers AI** (`env.AI.run(...)` using an available vision/OCR model like `@cf/moondream3.1-9b-a2b` or similar current Cloudflare catalog model) **OR** **OCR.space Free API** (`25,000 requests/month`, accepts Telegram's public `file_path` download URL directly—watch out for its 1 MB free-tier file size cap).
2. **Tier 2 (High-Accuracy Vision LLM Fallback):**
   - **Google AI Studio (`gemini-3.5-flash-lite` or `gemma-4-31b-it`)** used as a fallback or triggered via command/caption (e.g., `/ai` or caption `fix`) when dealing with messy handwriting, complex layouts, or mathematical equations.
3. **Optional Tier 3:**
   - **LlamaParse** (`10,000 pages/month` free tier) or **Azure / Google Cloud Vision** (`1,000 units/month` free) if configured via environment variables.

---

## 4. Functional Requirements
- **Supported Inputs:**
  - Standard compressed Telegram photos (`message.photo` — select an optimal resolution, e.g., largest under 1 MB for OCR.space, or highest resolution for Vision LLMs).
  - Uncompressed image files sent via "Send as File" (`message.document` where `mime_type` starts with `image/`).
- **Telegram UX:**
  - Send a `sendChatAction` (`typing`) indicator while processing so the user knows the bot is working.
  - Handle Telegram's **4,096-character message limit** gracefully (split long extracted text into multiple sequential messages, or send as a `.txt` file if it exceeds a threshold).
  - Provide clear, user-friendly error messages when an image has no readable text or when all OCR providers are temporarily exhausted.
- **Security:**
  - Validate Telegram's `X-Telegram-Bot-Api-Secret-Token` header on incoming webhook requests so unauthorized callers cannot trigger the Worker and drain API quotas.
  - Optional `ALLOWED_USER_IDS` environment variable (comma-separated Telegram user IDs) to lock the bot down for personal use.

---

## 5. Project Structure
Keep the codebase clean, modular, and easy to deploy via Wrangler:
```text
tg-ocr-bot/
├── wrangler.toml          # Worker config, optional [ai] binding, and non-secret vars
├── package.json           # Dependencies (minimal or zero runtime deps)
├── src/
│   ├── index.js           # Webhook entry point, secret token check, ctx.waitUntil routing
│   ├── telegram.js        # Telegram Bot API helpers (getFile, sendMessage, sendDocument, sendChatAction)
│   ├── ocr/
│   │   ├── index.js       # Waterfall orchestrator & fallback logic
│   │   ├── ocrspace.js    # OCR.space adapter
│   │   ├── gemini.js      # Google AI Studio adapter
│   │   └── workersAi.js   # Cloudflare Workers AI adapter (optional)
│   └── utils.js           # Chunked base64 encoder, text splitter, image size selector
└── README.md              # Step-by-step setup, secrets config, and setWebhook curl command
```

---

## 6. Open-Ended Enhancements (Creative Freedom for the Implementing AI)
The implementing AI is encouraged to design and include helpful quality-of-life features that fit cleanly within Cloudflare Workers' constraints, such as:
- **Caption-Driven Modes:** Letting the user type a caption when sending an image (e.g., `translate to english`, `markdown`, `table`, `summary`, or `code`) to dynamically adjust the OCR post-processing prompt.
- **Bot Commands (`/start`, `/help`, `/status`, `/provider`):** Allowing the user to check which OCR providers are configured/healthy or force a specific OCR engine for their next image.
- **Interactive Inline Keyboard Buttons:** Attaching inline buttons below the extracted text (e.g., *"Clean up with AI"*, *"Translate"*, or *"Send as .txt"*) using `callback_query` handlers—using stateless callback payloads so no database is required.
- **KV / Rate-Limit Tracking (Optional):** Using Cloudflare KV (if bound) to track daily usage counts per provider and automatically skip a provider for the rest of the day once it hits a `429` quota limit.

---

## 7. Deliverables Expected from the AI
1. Complete, production-ready source files matching the structure above.
2. A well-commented `wrangler.toml`.
3. A clear `README.md` explaining:
   - How to get free API keys (OCR.space / Google AI Studio / Telegram `@BotFather`).
   - How to set Cloudflare secrets (`wrangler secret put ...`).
   - How to register the Telegram webhook with the secret token enabled.