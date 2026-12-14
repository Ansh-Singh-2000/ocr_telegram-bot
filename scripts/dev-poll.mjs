/**
 * Local laptop development bridge (NOT deployed to Cloudflare Workers).
 * Polls Telegram `getUpdates` and forwards each update as a webhook POST
 * to `wrangler dev` running on http://127.0.0.1:8787.
 */

import fs from "node:fs";
import path from "node:path";

function loadDevVars() {
  const varsPath = path.resolve(process.cwd(), ".dev.vars");
  if (!fs.existsSync(varsPath)) return;
  const lines = fs.readFileSync(varsPath, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (!process.env[key]) {
      process.env[key] = val;
    }
  }
}

loadDevVars();

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const SECRET = process.env.TELEGRAM_WEBHOOK_SECRET || "";
const WORKER_URL = process.env.LOCAL_WORKER_URL || "http://127.0.0.1:8787/";

if (!TOKEN || TOKEN.includes("YOUR_TELEGRAM_BOT_TOKEN")) {
  console.error("Error: Set TELEGRAM_BOT_TOKEN in .dev.vars before running dev:poll.");
  process.exit(1);
}

async function telegramCall(method, params = {}) {
  const res = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  const data = await res.json();
  if (!data.ok) {
    throw new Error(`Telegram ${method} error: ${data.description}`);
  }
  return data.result;
}

async function main() {
  // Ensure no webhook blocks getUpdates during local testing
  await telegramCall("deleteWebhook", { drop_pending_updates: false });
  console.log(`Local polling bridge started -> forwarding to ${WORKER_URL}`);
  console.log("Send a photo or /start to your bot in Telegram...\n");

  let offset = 0;
  while (true) {
    try {
      const updates = await telegramCall("getUpdates", {
        offset,
        timeout: 25,
      });

      for (const update of updates) {
        offset = update.update_id + 1;
        console.log(`[update ${update.update_id}] forwarding to local Worker...`);
        const headers = { "Content-Type": "application/json" };
        if (SECRET) headers["X-Telegram-Bot-Api-Secret-Token"] = SECRET;

        const res = await fetch(WORKER_URL, {
          method: "POST",
          headers,
          body: JSON.stringify(update),
        });
        console.log(`[update ${update.update_id}] Worker responded: ${res.status}`);
      }
    } catch (err) {
      console.error("Polling error:", err.message);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

main();
