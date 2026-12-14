import {
  getFile,
  downloadFile,
  sendChatAction,
  sendMessage,
  editMessageText,
  answerCallbackQuery,
  sendDocument,
  setMyCommands,
} from "./telegram.js";
import {
  getUserSettings,
  updateUserSettings,
  hasPersistentStorage,
  saveLastResult,
  getLastResult,
  saveMessageOcrText,
  getMessageOcrText,
  getUserUsage,
  incrementUserUsage,
  isProviderRateLimited,
} from "./storage.js";
import {
  splitTextForTelegram,
  selectPhotoVariant,
  parseProviderSequence,
  maskKey,
  isUserAllowed,
} from "./utils.js";
import {
  PROVIDERS,
  KEY_PROVIDERS,
  VALID_PROVIDER_IDS,
  resolveUserSequence,
  resolveApiKey,
  runOcrPipeline,
} from "./ocr/index.js";
import {
  DEFAULT_GROQ_MODEL,
  processTextWithGroq,
  fetchGroqModels,
} from "./groq.js";

export const BOT_COMMANDS = [
  { command: "start", description: "Welcome & highlighted features" },
  { command: "provider", description: "Choose OCR engine or fallback order" },
  { command: "keys", description: "Add your own API keys & guides" },
  { command: "model", description: "Choose live Groq AI model" },
  { command: "usage", description: "Check daily usage & free quota" },
  { command: "status", description: "Active providers, keys & storage" },
  { command: "help", description: "Show commands & tips" },
];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET") {
      return Response.json({
        ok: true,
        service: "ocr-telegram-bot",
        storage: hasPersistentStorage(env) ? "cloudflare-kv" : "in-memory",
        providers: VALID_PROVIDER_IDS,
      });
    }

    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    // Verify Telegram webhook secret token if configured
    if (env.TELEGRAM_WEBHOOK_SECRET) {
      const headerSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
      if (headerSecret !== env.TELEGRAM_WEBHOOK_SECRET) {
        return new Response("Unauthorized", { status: 401 });
      }
    }

    let update;
    try {
      update = await request.json();
    } catch {
      return new Response("Bad Request", { status: 400 });
    }

    // Return 200 OK immediately so Telegram never retries; process in background
    ctx.waitUntil(
      handleUpdate(update, env).catch((err) => {
        console.error("Unhandled update error:", err);
      })
    );

    return new Response("OK", { status: 200 });
  },
};

/**
 * Route incoming Telegram update (message or callback_query).
 */
export async function handleUpdate(update, env) {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    console.error("TELEGRAM_BOT_TOKEN is not set.");
    return;
  }

  if (update.callback_query) {
    await handleCallbackQuery(update.callback_query, env, token);
    return;
  }

  const message = update.message;
  if (!message) return;

  const chatId = message.chat.id;
  const userId = message.from?.id ?? chatId;

  if (!isUserAllowed(userId, env)) {
    await sendMessage(token, chatId, "Sorry, this bot is restricted to authorized users.");
    return;
  }

  const text = (message.text || "").trim();
  const userSettings = await getUserSettings(env, userId);

  // Handle pending interactive API key entry
  if (text && !text.startsWith("/") && userSettings.pendingAction?.type === "setkey") {
    const providerId = userSettings.pendingAction.provider;
    await saveUserKey(env, token, chatId, userId, providerId, text);
    return;
  }

  if (text.startsWith("/")) {
    await handleCommand(text, message, userSettings, env, token);
    return;
  }

  // Reply to any bot OCR message to edit/transform it with Groq AI
  if (text && message.reply_to_message) {
    await handleReplyAiEdit(message, text, userSettings, env, token);
    return;
  }

  if (message.photo || (message.document && message.document.mime_type?.startsWith("image/"))) {
    await handleImageMessage(message, userSettings, env, token);
    return;
  }

  await sendMessage(
    token,
    chatId,
    "Send me any photo or uncompressed image file, and I will extract the text for you.\n" +
      "Use /provider to choose your OCR engine or fallback order, and /keys to add your own API keys."
  );
}

async function handleCommand(rawText, message, userSettings, env, token) {
  const chatId = message.chat.id;
  const userId = message.from?.id ?? chatId;
  const [cmdRaw, ...args] = rawText.split(/\s+/);
  const cmd = cmdRaw.split("@")[0].toLowerCase();

  if (cmd === "/start" || cmd === "/help") {
    // Register "/" autocomplete menu in Telegram
    await setMyCommands(token, BOT_COMMANDS);

    const seq = resolveUserSequence(userSettings, env);
    const lines = [
      "<b>Serverless OCR &amp; AI Bot</b>",
      "Send any photo or uncompressed image file to extract text.",
      "",
      `<b>Your OCR Order:</b> ${seq.map((id) => PROVIDERS[id]?.name || id).join(" → ")}`,
      "<i>(Available OCR engines: Cloudflare Workers AI, OCR.space, LlamaParse)</i>",
      "",
      "✨ <b>Special Features</b>",
      "• <b>Reply to any OCR result</b> with an instruction (e.g. <i>\"convert to JSON\"</i>, <i>\"summarize\"</i>, <i>\"translate to Hindi\"</i>) and Groq AI will edit it!",
      "• <b>Image Captions:</b> Add a caption like <code>markdown</code>, <code>table</code>, <code>code</code>, <code>summary</code>, <code>fix</code>, or <code>translate to Spanish</code> when sending an image.",
      "• <b>Custom OCR Sequence:</b> Use /provider to pick 1 engine or build your own fallback order.",
      "• <b>Bring Your Own Keys:</b> Use /keys to add free OCR.space (25k/mo) or Groq AI keys with zero bot limits.",
      "",
      "<b>Commands</b>",
      "/provider — Pick OCR engine or fallback sequence",
      "/keys — Add your API keys &amp; view signup guides",
      "/model — Pick live Groq AI model",
      "/usage — Check today's usage &amp; free quota",
      "/status — Active providers, keys &amp; storage",
    ];
    await sendMessage(token, chatId, lines.join("\n"), { parse_mode: "HTML" });
    return;
  }

  if (cmd === "/status") {
    const seq = resolveUserSequence(userSettings, env);
    const storageMode = hasPersistentStorage(env)
      ? "Cloudflare KV (persistent)"
      : "In-memory (temporary; bind BOT_KV for persistence)";

    const formatStatus = (id, p) => {
      const { source } = resolveApiKey(id, userSettings, env);
      if (source === "builtin") return `• ${p.name} (\`${id}\`): Ready (Built-in)`;
      if (source === "user") return `• ${p.name} (\`${id}\`): Ready (Your key: ${maskKey(userSettings.keys[id])})`;
      if (source === "shared") return `• ${p.name} (\`${id}\`): Ready (Shared bot key)`;
      return `• ${p.name} (\`${id}\`): Not configured`;
    };

    const ocrLines = VALID_PROVIDER_IDS.map((id) => formatStatus(id, PROVIDERS[id]));
    const groqLine = formatStatus("groq", KEY_PROVIDERS.groq);

    const msg = [
      `Storage: ${storageMode}`,
      `Active OCR order: ${seq.join(" -> ")}`,
      "",
      "OCR Providers:",
      ...ocrLines,
      "",
      "AI Post-Processing:",
      groqLine,
    ].join("\n");

    await sendMessage(token, chatId, msg);
    return;
  }

  if (cmd === "/provider" || cmd === "/sequence") {
    if (args.length > 0) {
      const parsed = parseProviderSequence(args.join(" "), VALID_PROVIDER_IDS);
      if (parsed.length === 0) {
        await sendMessage(
          token,
          chatId,
          `No valid provider IDs found. Valid IDs: ${VALID_PROVIDER_IDS.join(", ")}`
        );
        return;
      }
      await updateUserSettings(env, userId, { sequence: parsed, pendingAction: null });
      await sendMessage(
        token,
        chatId,
        `OCR sequence updated to:\n${parsed.map((id, i) => `${i + 1}. ${PROVIDERS[id].name} (${id})`).join("\n")}`
      );
      return;
    }

    await sendProviderMenu(token, chatId, userSettings, env);
    return;
  }

  if (cmd === "/keys") {
    await sendKeysMenu(token, chatId, userSettings, env);
    return;
  }

  if (cmd === "/setkey") {
    const providerId = (args[0] || "").toLowerCase();
    const apiKey = args.slice(1).join(" ").trim();
    const provider = KEY_PROVIDERS[providerId];
    if (!provider) {
      await sendMessage(
        token,
        chatId,
        "Usage: `/setkey <provider> <api_key>`\n" +
          `Providers needing keys: ${Object.keys(KEY_PROVIDERS).join(", ")}.\n` +
          "Use /keys for step-by-step guides on getting free keys."
      );
      return;
    }
    if (!apiKey) {
      await updateUserSettings(env, userId, {
        pendingAction: { type: "setkey", provider: providerId },
      });
      await sendMessage(
        token,
        chatId,
        `${provider.keyGuide}\n\nReply with your ${provider.name} API key now:`
      );
      return;
    }
    await saveUserKey(env, token, chatId, userId, providerId, apiKey);
    return;
  }

  if (cmd === "/clearkey") {
    const providerId = (args[0] || "").toLowerCase();
    const provider = KEY_PROVIDERS[providerId];
    if (!provider) {
      await sendMessage(
        token,
        chatId,
        "Usage: `/clearkey <provider>` (e.g. `/clearkey groq` or `/clearkey ocrspace`)"
      );
      return;
    }
    const nextKeys = { ...userSettings.keys };
    delete nextKeys[providerId];
    await updateUserSettings(env, userId, { keys: nextKeys, pendingAction: null });
    await sendMessage(token, chatId, `Removed your saved ${provider.name} API key.`);
    return;
  }

  if (cmd === "/agree") {
    await acceptWorkersAiLicense(env, token, chatId);
    return;
  }

  if (cmd === "/usage") {
    await sendUsageReport(env, token, chatId, userId, userSettings);
    return;
  }

  if (cmd === "/model") {
    await sendGroqModelPicker(env, token, chatId, userSettings);
    return;
  }

  await sendMessage(token, chatId, "Unknown command. Use /help to see available commands.");
}

async function sendUsageReport(env, token, chatId, userId, userSettings) {
  const usage = await getUserUsage(env, userId);
  const freeDailyLimit = Number(env?.FREE_DAILY_LIMIT ?? 3);
  const freeLine =
    freeDailyLimit > 0
      ? `Free-tier (Workers AI / shared keys) today: ${usage.freeCount}/${freeDailyLimit}`
      : `Free-tier (Workers AI / shared keys) today: ${usage.freeCount} (unlimited)`;

  const allServices = [...VALID_PROVIDER_IDS, "groq"];
  const providerLines = [];
  for (const id of allServices) {
    const p = PROVIDERS[id] || KEY_PROVIDERS[id];
    const { source } = resolveApiKey(id, userSettings, env);
    const scope = source === "user" ? `user:${userId}` : "shared";
    const limited = await isProviderRateLimited(env, id, scope);
    const todayCount = usage.byProvider[id] || 0;
    const monthCount = usage.monthlyByProvider[id] || 0;
    const quotaNote = limited ? " [429 cooldown today]" : "";
    const keyNote = source === "user" ? "your key" : source === "none" ? "no key" : "free tier";
    providerLines.push(
      `• ${p.name}: ${todayCount} today | ${monthCount} this month (${keyNote})${quotaNote}`
    );
  }

  const msg = [
    "Usage & Limits (UTC):",
    freeLine,
    "",
    "By Service (Today | This Month):",
    ...providerLines,
    "",
    "Note: External APIs do not expose a live remaining-quota endpoint; monthly counts & 429 cooldowns are tracked by the bot.",
    "Add your own key via /keys to bypass the bot's daily free limit.",
  ].join("\n");

  await sendMessage(token, chatId, msg);
}

async function sendGroqModelPicker(env, token, chatId, userSettings) {
  const { key } = resolveApiKey("groq", userSettings, env);
  if (!key) {
    await sendMessage(
      token,
      chatId,
      "Please set a Groq API key first (`/setkey groq YOUR_KEY`) so I can fetch the live model list from Groq.\nUse /keys for instructions."
    );
    return;
  }

  await sendChatAction(token, chatId, "typing");
  try {
    const models = await fetchGroqModels(key);
    if (models.length === 0) {
      await sendMessage(token, chatId, "No compatible Groq chat models were returned by the API.");
      return;
    }

    const currentModel = userSettings.groqModel || env?.GROQ_MODEL || DEFAULT_GROQ_MODEL;
    const topModels = models.slice(0, 12);
    const keyboard = topModels.map((m) => [
      {
        text: `${m.id === currentModel ? "✓ " : ""}${m.displayName}`,
        callback_data: `model:select:${m.id}`,
      },
    ]);

    await sendMessage(
      token,
      chatId,
      `Current Groq model: \`${currentModel}\`\nTap a model below to switch:`,
      { reply_markup: { inline_keyboard: keyboard } }
    );
  } catch (err) {
    await sendMessage(token, chatId, `Could not fetch Groq models: ${err.message}`);
  }
}

async function acceptWorkersAiLicense(env, token, chatId) {
  if (!env?.AI) {
    await sendMessage(token, chatId, "Cloudflare Workers AI binding (env.AI) is not configured.");
    return;
  }
  const model = env.WORKERS_AI_MODEL || "@cf/meta/llama-3.2-11b-vision-instruct";
  try {
    await env.AI.run(model, { prompt: "agree" });
    await sendMessage(
      token,
      chatId,
      `Accepted the license for \`${model}\`. Please send your image again!`
    );
  } catch (err) {
    const msg = err?.message || String(err);
    if (msg.toLowerCase().includes("thank you for agreeing")) {
      await sendMessage(
        token,
        chatId,
        `Accepted the license for \`${model}\`. Please send your image again!`
      );
      return;
    }
    await sendMessage(token, chatId, `Could not submit license agreement: ${msg}`);
  }
}

async function saveUserKey(env, token, chatId, userId, providerId, apiKey) {
  const cleanKey = apiKey.trim();
  const provider = KEY_PROVIDERS[providerId];
  await updateUserSettings(env, userId, {
    keys: { [providerId]: cleanKey },
    pendingAction: null,
  });
  await sendMessage(
    token,
    chatId,
    `Saved your ${provider?.name || providerId} API key (${maskKey(cleanKey)}).\n` +
      "Your personal key will be used whenever this service runs."
  );
}

async function sendProviderMenu(token, chatId, userSettings, env, editMessageId = null) {
  const current = resolveUserSequence(userSettings, env);
  const draft = userSettings.pendingAction?.type === "sequence"
    ? userSettings.pendingAction.sequence || []
    : null;

  const textLines = [
    "Choose your OCR method or build a custom fallback sequence:",
    `Current: ${current.map((id) => PROVIDERS[id]?.name || id).join(" -> ")}`,
  ];

  if (draft) {
    textLines.push(
      `Building sequence: ${draft.length ? draft.map((id) => PROVIDERS[id].name).join(" -> ") : "(empty — tap providers in order)"}`
    );
  }

  const keyboard = [];

  if (draft) {
    // Sequence builder mode: tap providers in desired order
    for (const id of VALID_PROVIDER_IDS) {
      const idx = draft.indexOf(id);
      const prefix = idx >= 0 ? `#${idx + 1} ` : "+ ";
      keyboard.push([{ text: `${prefix}${PROVIDERS[id].name}`, callback_data: `seq:toggle:${id}` }]);
    }
    keyboard.push([
      { text: "Save Sequence", callback_data: "seq:save" },
      { text: "Cancel", callback_data: "seq:cancel" },
    ]);
  } else {
    // Single-provider quick selection
    keyboard.push(
      VALID_PROVIDER_IDS.slice(0, 2).map((id) => ({
        text: `Only: ${PROVIDERS[id].name}`,
        callback_data: `prov:only:${id}`,
      }))
    );
    keyboard.push(
      VALID_PROVIDER_IDS.slice(2).map((id) => ({
        text: `Only: ${PROVIDERS[id].name}`,
        callback_data: `prov:only:${id}`,
      }))
    );
    keyboard.push([
      { text: "Build Custom Fallback Sequence", callback_data: "seq:start" },
      { text: "Reset to Default", callback_data: "prov:default" },
    ]);
  }

  const payload = { reply_markup: { inline_keyboard: keyboard } };
  if (editMessageId) {
    await editMessageText(token, chatId, editMessageId, textLines.join("\n"), payload);
  } else {
    await sendMessage(token, chatId, textLines.join("\n"), payload);
  }
}

async function sendKeysMenu(token, chatId, userSettings, env) {
  const keyIds = Object.keys(KEY_PROVIDERS);
  const lines = [
    "External API Keys (BYO Key):",
    "Add your own free API keys so you never hit bot or shared limits.",
    "",
  ];

  const keyboard = [];
  for (const id of keyIds) {
    const p = KEY_PROVIDERS[id];
    const { source } = resolveApiKey(id, userSettings, env);
    const status =
      source === "user"
        ? `Your key (${maskKey(userSettings.keys[id])})`
        : source === "shared"
          ? "Using shared bot key"
          : "Not set";
    lines.push(`• ${p.name} (${id}): ${status}`);
    keyboard.push([
      { text: `How to get ${p.name} key`, callback_data: `key:guide:${id}` },
      { text: `Set ${p.name} key`, callback_data: `key:set:${id}` },
    ]);
  }

  await sendMessage(token, chatId, lines.join("\n"), {
    reply_markup: { inline_keyboard: keyboard },
  });
}

async function handleImageMessage(message, userSettings, env, token) {
  const chatId = message.chat.id;
  const userId = message.from?.id ?? chatId;
  const caption = (message.caption || "").trim();

  await sendChatAction(token, chatId, "typing");

  const sequence = resolveUserSequence(userSettings, env);

  // Lazy per-request caches so we only call getFile / downloadFile when needed
  const urlCache = new Map();
  const imageCache = new Map();

  const resolveVariantFileId = (preference) => {
    if (message.document) return message.document.file_id;
    const maxBytes = preference === "under1mb" ? 1024 * 1024 : Infinity;
    const variant = selectPhotoVariant(message.photo, maxBytes);
    return variant?.file_id;
  };

  const getUrl = async (preference = "full") => {
    const fileId = resolveVariantFileId(preference);
    if (!fileId) throw new Error("No image file_id found.");
    if (!urlCache.has(fileId)) {
      urlCache.set(fileId, await getFile(token, fileId));
    }
    return urlCache.get(fileId);
  };

  const getImage = async (preference = "full") => {
    const info = await getUrl(preference);
    if (!imageCache.has(info.fileUrl)) {
      imageCache.set(info.fileUrl, await downloadFile(info.fileUrl));
    }
    return imageCache.get(info.fileUrl);
  };

  const result = await runOcrPipeline({
    sequence,
    userId,
    userSettings,
    getImage,
    getUrl,
    caption,
    env,
  });

  if (!result.text) {
    const attemptLines = result.attempts.map(
      (a) => `- ${a.name}: ${a.reason || a.status}`
    );
    const needsLicense = result.attempts.some((a) => a.needsLicenseAgreement);
    const replyMarkup = needsLicense
      ? {
          inline_keyboard: [
            [{ text: "Accept Workers AI License (/agree)", callback_data: "ai:agree" }],
          ],
        }
      : undefined;

    await sendMessage(
      token,
      chatId,
      [
        "Could not extract any text from this image.",
        "",
        "Provider attempts:",
        ...attemptLines,
        "",
        "Tip: Use /keys to add your own free API key or /provider to change your OCR order.",
      ].join("\n"),
      { reply_to_message_id: message.message_id, reply_markup: replyMarkup }
    );
    return;
  }

  let finalText = result.text;
  let viaLabel = result.providerName;

  // If user added an image caption and OCR came from a non-LLM engine, apply it via Groq AI
  if (caption && result.providerId !== "workers_ai") {
    const { key: groqKey, source: groqSource } = resolveApiKey("groq", userSettings, env);
    if (groqKey) {
      try {
        const groqRes = await processTextWithGroq({
          text: finalText,
          instruction: caption,
          apiKey: groqKey,
          userSettings,
          env,
        });
        if (groqRes.text) {
          await incrementUserUsage(env, userId, "groq", groqSource);
          finalText = groqRes.text;
          viaLabel = `${result.providerName} + Groq AI (${groqRes.model})`;
        }
      } catch {
        // Keep raw OCR text if Groq post-processing fails
      }
    }
  }

  await saveLastResult(env, chatId, finalText, result.providerId);

  const actionKeyboard = {
    inline_keyboard: [
      [
        { text: "Clean up with AI", callback_data: "act:fix" },
        { text: "Translate to English", callback_data: "act:translate" },
      ],
      [{ text: "Send as .txt", callback_data: "act:txt" }],
    ],
  };

  // If very long, send directly as a .txt document
  if (finalText.length > 12000) {
    await sendDocument(
      token,
      chatId,
      "extracted_text.txt",
      finalText,
      `Extracted ${finalText.length} chars via ${viaLabel}.`,
      message.message_id
    );
    return;
  }

  const chunks = splitTextForTelegram(finalText, 3900);
  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    const body = isLast
      ? `${chunks[i]}\n\n— Extracted via ${viaLabel} (Reply to this message to edit with AI)`
      : chunks[i];
    const sent = await sendMessage(token, chatId, body, {
      reply_to_message_id: i === 0 ? message.message_id : undefined,
      reply_markup: isLast ? actionKeyboard : undefined,
    });
    if (sent?.message_id) {
      await saveMessageOcrText(env, chatId, sent.message_id, finalText);
    }
  }
}

async function handleReplyAiEdit(message, instruction, userSettings, env, token) {
  const chatId = message.chat.id;
  const userId = message.from?.id ?? chatId;
  const replyMsg = message.reply_to_message;

  // Look up stored OCR text for that message ID, or fall back to its text
  let sourceText = await getMessageOcrText(env, chatId, replyMsg.message_id);
  if (!sourceText && replyMsg.text) {
    sourceText = replyMsg.text.replace(/\n\n— (?:Extracted|Edited) via .+$/s, "").trim();
  }

  if (!sourceText) {
    await sendMessage(
      token,
      chatId,
      "Reply to an OCR text message from me with your instruction (e.g. \"convert to JSON\" or \"summarize\").",
      { reply_to_message_id: message.message_id }
    );
    return;
  }

  const { key: groqKey, source: groqSource } = resolveApiKey("groq", userSettings, env);
  if (!groqKey) {
    await sendMessage(
      token,
      chatId,
      "To edit OCR text with AI replies, add a free Groq API key via `/setkey groq YOUR_KEY`.\nUse /keys for step-by-step instructions.",
      { reply_to_message_id: message.message_id }
    );
    return;
  }

  await sendChatAction(token, chatId, "typing");
  try {
    const groqRes = await processTextWithGroq({
      text: sourceText,
      instruction,
      apiKey: groqKey,
      userSettings,
      env,
    });

    if (!groqRes.text) {
      await sendMessage(token, chatId, "Groq AI returned an empty response.", {
        reply_to_message_id: message.message_id,
      });
      return;
    }

    await incrementUserUsage(env, userId, "groq", groqSource);
    await saveLastResult(env, chatId, groqRes.text, "groq");
    const actionKeyboard = {
      inline_keyboard: [
        [
          { text: "Clean up with AI", callback_data: "act:fix" },
          { text: "Translate to English", callback_data: "act:translate" },
        ],
        [{ text: "Send as .txt", callback_data: "act:txt" }],
      ],
    };

    const chunks = splitTextForTelegram(groqRes.text, 3900);
    for (let i = 0; i < chunks.length; i++) {
      const isLast = i === chunks.length - 1;
      const body = isLast ? `${chunks[i]}\n\n— Edited via Groq AI (${groqRes.model})` : chunks[i];
      const sent = await sendMessage(token, chatId, body, {
        reply_to_message_id: i === 0 ? message.message_id : undefined,
        reply_markup: isLast ? actionKeyboard : undefined,
      });
      if (sent?.message_id) {
        await saveMessageOcrText(env, chatId, sent.message_id, groqRes.text);
      }
    }
  } catch (err) {
    await sendGroqError(token, chatId, err, message.message_id);
  }
}

async function sendGroqError(token, chatId, err, replyToMessageId) {
  if (err?.isModelError) {
    await sendMessage(
      token,
      chatId,
      `Groq model error: ${err.message}\n\nTap below or run /model to pick an active Groq model:`,
      {
        reply_to_message_id: replyToMessageId,
        reply_markup: {
          inline_keyboard: [[{ text: "Choose Groq Model (/model)", callback_data: "model:picker" }]],
        },
      }
    );
    return;
  }
  await sendMessage(token, chatId, `Groq AI error: ${err.message}`, {
    reply_to_message_id: replyToMessageId,
  });
}

async function handleCallbackQuery(query, env, token) {
  const data = query.data || "";
  const chatId = query.message?.chat?.id;
  const messageId = query.message?.message_id;
  const userId = query.from?.id ?? chatId;

  if (!chatId || !isUserAllowed(userId, env)) {
    await answerCallbackQuery(token, query.id, "Unauthorized", true);
    return;
  }

  const userSettings = await getUserSettings(env, userId);

  if (data === "ai:agree") {
    await answerCallbackQuery(token, query.id, "Submitting license agreement...");
    await acceptWorkersAiLicense(env, token, chatId);
    return;
  }

  if (data === "model:picker") {
    await answerCallbackQuery(token, query.id);
    await sendGroqModelPicker(env, token, chatId, userSettings);
    return;
  }

  if (data.startsWith("model:select:")) {
    const modelId = data.slice("model:select:".length);
    await updateUserSettings(env, userId, { groqModel: modelId });
    await answerCallbackQuery(token, query.id, `Switched Groq model to ${modelId}`);
    await sendMessage(token, chatId, `Groq model updated to \`${modelId}\`.`);
    return;
  }

  // Provider selection callbacks
  if (data.startsWith("prov:only:")) {
    const id = data.slice("prov:only:".length);
    if (PROVIDERS[id]) {
      await updateUserSettings(env, userId, { sequence: [id], pendingAction: null });
      await answerCallbackQuery(token, query.id, `Selected ${PROVIDERS[id].name}`);
      await sendProviderMenu(token, chatId, await getUserSettings(env, userId), env, messageId);
    }
    return;
  }

  if (data === "prov:default") {
    await updateUserSettings(env, userId, { sequence: null, pendingAction: null });
    await answerCallbackQuery(token, query.id, "Reset to default sequence");
    await sendProviderMenu(token, chatId, await getUserSettings(env, userId), env, messageId);
    return;
  }

  // Custom sequence builder callbacks
  if (data === "seq:start") {
    const updated = await updateUserSettings(env, userId, {
      pendingAction: { type: "sequence", sequence: [] },
    });
    await answerCallbackQuery(token, query.id, "Tap providers in your preferred order");
    await sendProviderMenu(token, chatId, updated, env, messageId);
    return;
  }

  if (data.startsWith("seq:toggle:")) {
    const id = data.slice("seq:toggle:".length);
    const currentDraft = userSettings.pendingAction?.sequence || [];
    const nextDraft = currentDraft.includes(id)
      ? currentDraft.filter((x) => x !== id)
      : [...currentDraft, id];
    const updated = await updateUserSettings(env, userId, {
      pendingAction: { type: "sequence", sequence: nextDraft },
    });
    await answerCallbackQuery(token, query.id);
    await sendProviderMenu(token, chatId, updated, env, messageId);
    return;
  }

  if (data === "seq:save") {
    const draft = userSettings.pendingAction?.sequence || [];
    if (draft.length === 0) {
      await answerCallbackQuery(token, query.id, "Pick at least one provider first!", true);
      return;
    }
    const updated = await updateUserSettings(env, userId, {
      sequence: draft,
      pendingAction: null,
    });
    await answerCallbackQuery(token, query.id, "Custom sequence saved!");
    await sendProviderMenu(token, chatId, updated, env, messageId);
    return;
  }

  if (data === "seq:cancel") {
    const updated = await updateUserSettings(env, userId, { pendingAction: null });
    await answerCallbackQuery(token, query.id, "Cancelled");
    await sendProviderMenu(token, chatId, updated, env, messageId);
    return;
  }

  // API key guide & entry callbacks
  if (data.startsWith("key:guide:")) {
    const id = data.slice("key:guide:".length);
    const provider = KEY_PROVIDERS[id];
    if (provider) {
      await answerCallbackQuery(token, query.id);
      await sendMessage(token, chatId, provider.keyGuide);
    }
    return;
  }

  if (data.startsWith("key:set:")) {
    const id = data.slice("key:set:".length);
    const provider = KEY_PROVIDERS[id];
    if (provider) {
      await updateUserSettings(env, userId, {
        pendingAction: { type: "setkey", provider: id },
      });
      await answerCallbackQuery(token, query.id);
      await sendMessage(
        token,
        chatId,
        `${provider.keyGuide}\n\nReply with your ${provider.name} API key now (or run \`/setkey ${id} YOUR_KEY\`):`
      );
    }
    return;
  }

  // Post-OCR inline actions
  if (data.startsWith("act:")) {
    const action = data.slice("act:".length);
    const last = await getLastResult(env, chatId);
    if (!last?.text) {
      await answerCallbackQuery(token, query.id, "Text expired. Please send the image again.", true);
      return;
    }

    if (action === "txt") {
      await answerCallbackQuery(token, query.id, "Sending .txt file...");
      await sendDocument(token, chatId, "extracted_text.txt", last.text);
      return;
    }

    if (action === "fix" || action === "translate") {
      const { key, source: groqSource } = resolveApiKey("groq", userSettings, env);
      if (!key) {
        await answerCallbackQuery(
          token,
          query.id,
          "Set a Groq key via /setkey groq <key> to use AI post-processing.",
          true
        );
        return;
      }

      await answerCallbackQuery(token, query.id, "Processing with Groq AI...");
      await sendChatAction(token, chatId, "typing");

      const instruction =
        action === "fix"
          ? "Clean up and fix any OCR typos, broken line wraps, or formatting issues in this text. Return only the cleaned text."
          : "Translate this extracted text into natural English, preserving structure. Return only the translation.";

      try {
        const groqRes = await processTextWithGroq({
          text: last.text,
          instruction,
          apiKey: key,
          userSettings,
          env,
        });
        await incrementUserUsage(env, userId, "groq", groqSource);
        const chunks = splitTextForTelegram(groqRes.text, 3900);
        for (let i = 0; i < chunks.length; i++) {
          const isLast = i === chunks.length - 1;
          const body = isLast
            ? `${chunks[i]}\n\n— Edited via Groq AI (${groqRes.model})`
            : chunks[i];
          const sent = await sendMessage(token, chatId, body);
          if (sent?.message_id) {
            await saveMessageOcrText(env, chatId, sent.message_id, groqRes.text);
          }
        }
      } catch (err) {
        await sendGroqError(token, chatId, err);
      }
    }
  }
}
