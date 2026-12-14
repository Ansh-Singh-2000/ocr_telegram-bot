# Serverless Telegram OCR Bot (Cloudflare Workers)

A zero-maintenance, serverless Telegram OCR bot built for **Cloudflare Workers**. Send any photo or uncompressed image file to extract text, with **user-configurable OCR engines / fallback sequences** and **Bring-Your-Own (BYO) API keys** directly inside Telegram.

---

## Features

- **User-Selectable OCR Method & Custom Fallback Sequence:** No hardcoded waterfall. Every user can pick a single OCR engine (`/provider`) or build their own fallback order (e.g., `ocrspace -> workers_ai` via `/sequence` or the interactive inline builder).
- **Groq AI Post-Processing & Reply-to-Edit:**
  - **Reply to any OCR result** with an instruction (e.g., *"convert to JSON"*, *"summarize"*, *"translate to Hindi"*) and Groq AI transforms it.
  - **Image Captions:** Add captions like `markdown`, `table`, `code`, `summary`, `fix`, or `translate to Spanish` when sending an image.
  - **Live Model Picker (`/model`):** Fetches current models from Groq's API so you can switch models anytime without redeploying.
- **Bring Your Own API Keys (`/keys` & `/setkey`):** Users can enter their own free API keys inside Telegram—with built-in step-by-step guides—and bypass the bot's daily free-tier limit (`FREE_DAILY_LIMIT`).
- **Cloudflare Workers Free-Tier Safe:**
  - Webhook-only in production (`POST /`), returning `200 OK` immediately and processing inside `ctx.waitUntil()`.
  - Zero local CPU-heavy WASM/Tesseract—all OCR runs via external APIs or Cloudflare Workers AI.
  - Chunked Base64 encoding to prevent call-stack overflows.
- **Smart Telegram UX:**
  - Automatically registers `/` command autocomplete via `setMyCommands`.
  - Supports both compressed photos (`message.photo`) and uncompressed image documents (`message.document`).
  - Inline post-OCR buttons: **Clean up with AI**, **Translate to English**, and **Send as .txt**.
  - Automatic `.txt` file export for very long extractions (>12,000 chars) and clean splitting under Telegram's 4,096-char limit.
- **Daily & Monthly Usage Tracking (`/usage`):** Tracks daily free-tier limits (`FREE_DAILY_LIMIT = 3` by default), monthly per-provider usage (great for monthly quotas like OCR.space's 25,000/mo), and `429` cooldowns in Cloudflare KV (`BOT_KV`).
- **Smart Model Error Assistance:** If a Groq model is deprecated or unavailable (`404`), the bot prompts you with a one-tap button to open `/model` and switch to an active model.

---

## Supported Services

| ID | Service | Role | Key Required? | Free Tier |
| :--- | :--- | :--- | :--- | :--- |
| `workers_ai` | Cloudflare Workers AI | OCR | No (`[ai]` binding) | 10,000 Neurons/day |
| `ocrspace` | OCR.space | OCR | Yes | 25,000 requests/month (1 MB/image) |
| `llamaparse` | LlamaParse | OCR (docs/tables) | Yes | 10,000 pages/month |
| `groq` | Groq AI | AI edits, captions, cleanup | Yes | Generous free tier (ultra-fast) |

---

## How to Get Free API Keys

1. **Telegram Bot Token (`TELEGRAM_BOT_TOKEN`)**:
   - Open [@BotFather](https://t.me/BotFather) on Telegram, send `/newbot`, follow the prompts, and copy the HTTP API token.
2. **OCR.space (`ocrspace`)**:
   - Visit [https://ocr.space/ocrapi/freekey](https://ocr.space/ocrapi/freekey), enter your email, and copy the key sent to your inbox.
3. **Groq AI (`groq`)**:
   - Visit [https://console.groq.com/keys](https://console.groq.com/keys), sign in, and click **Create API Key** (`gsk_...`).
4. **LlamaParse (`llamaparse`)** *(optional)*:
   - Visit [https://cloud.llamaindex.ai/](https://cloud.llamaindex.ai/), sign in, open **API Keys**, and generate a key.

Users can also view these instructions directly in Telegram using `/keys` and save their personal key with `/setkey <provider> <api_key>`.

---

## Project Structure

```text
ocr_telegram-bot/
├── wrangler.toml          # Worker config, [ai] binding, optional BOT_KV, and vars
├── package.json           # Scripts (dev, dev:poll, deploy, test)
├── .dev.vars.example      # Local secrets template
├── src/
│   ├── index.js           # Webhook entry point, auth, commands, and callback handlers
│   ├── telegram.js        # Telegram Bot API helpers
│   ├── storage.js         # Cloudflare KV + in-memory fallback for user settings
│   ├── utils.js           # Chunked Base64, text splitter, photo selector, prompts
│   ├── groq.js            # Groq AI client (post-OCR edits, cleanup, live models)
│   └── ocr/
│       ├── index.js       # User-configurable OCR sequence orchestrator
│       ├── workersAi.js   # Cloudflare Workers AI adapter
│       ├── ocrspace.js    # OCR.space adapter
│       └── llamaparse.js  # LlamaParse adapter
├── ARCHITECTURE.md        # Detailed architecture, KV schema & request flow
├── scripts/
│   └── dev-poll.mjs       # Local-only polling bridge for testing on your laptop
└── test/
    └── bot.test.js        # Unit & webhook tests
```

---

## Local Testing (On Your Laptop)

1. **Install dependencies:**
   ```bash
   npm install
   ```
2. **Run unit tests:**
   ```bash
   npm test
   ```
3. **Create `.dev.vars`:**
   ```bash
   cp .dev.vars.example .dev.vars
   ```
   Edit `.dev.vars` and set your `TELEGRAM_BOT_TOKEN` and any random `TELEGRAM_WEBHOOK_SECRET`.
4. **Start the local Worker (Terminal 1):**
   ```bash
   npm run dev
   ```
5. **Start the local Telegram polling bridge (Terminal 2):**
   ```bash
   npm run dev:poll
   ```
   Now open your bot in Telegram, send `/start`, `/provider`, `/keys`, and a photo!

---

## Deploy to Cloudflare Workers via GitHub

1. **Push this repository to GitHub.**
2. In the [Cloudflare Dashboard](https://dash.cloudflare.com/):
   - Go to **Workers & Pages** → **Create** → **Create Worker** → **Import a repository** (connect your GitHub account and select `Ansh-Singh-2000/ocr_telegram-bot`).
   - Build command: *(leave empty)*; Deploy command: `npx wrangler deploy`.
3. **Create & Bind KV Namespace (Recommended for persistent user settings):**
   - Go to **Storage & Databases** → **KV** → **Create a namespace** (e.g., `BOT_KV`).
   - In your Worker's **Settings** → **Bindings** → **Add** → **KV Namespace**:
     - Variable name: `BOT_KV`
     - KV namespace: select `BOT_KV`
4. **Add Secrets (Worker Settings → Variables and Secrets):**
   - `TELEGRAM_BOT_TOKEN` = your `@BotFather` token *(Secret)*
   - `TELEGRAM_WEBHOOK_SECRET` = any random secret string *(Secret)*
   - *(Optional)* `OCR_SPACE_API_KEY`, `GROQ_API_KEY`, `LLAMAPARSE_API_KEY` if you want shared fallback keys when `ALLOW_SHARED_KEYS` is `"true"`.
   - *(Optional)* `ALLOWED_USER_IDS` = comma-separated Telegram user IDs to restrict access.

---

## Connect Telegram Webhook

Once deployed, register your Worker URL with Telegram (replace `<BOT_TOKEN>`, `<YOUR_WORKER_URL>`, and `<YOUR_WEBHOOK_SECRET>`):

```bash
curl -X POST "https://api.telegram.org/bot<BOT_TOKEN>/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://<YOUR_WORKER_URL>",
    "secret_token": "<YOUR_WEBHOOK_SECRET>"
  }'
```

You should receive `{"ok":true,"result":true,"description":"Webhook was set"}`. Your bot is now live!
