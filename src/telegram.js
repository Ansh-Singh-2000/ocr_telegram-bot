/**
 * Lightweight Telegram Bot API client using native fetch().
 */

const TELEGRAM_API_BASE = "https://api.telegram.org";

async function callTelegram(token, method, payload) {
  const res = await fetch(`${TELEGRAM_API_BASE}/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!data.ok) {
    throw new Error(`Telegram ${method} failed: ${data.description || res.status}`);
  }
  return data.result;
}

/**
 * Resolve a Telegram file_id to its download URL and metadata.
 * @param {string} token
 * @param {string} fileId
 */
export async function getFile(token, fileId) {
  const file = await callTelegram(token, "getFile", { file_id: fileId });
  return {
    filePath: file.file_path,
    fileSize: file.file_size || 0,
    fileUrl: `${TELEGRAM_API_BASE}/file/bot${token}/${file.file_path}`,
  };
}

/**
 * Infer a valid image/* MIME type when Telegram's file server returns application/octet-stream.
 */
function inferImageMimeType(fileUrl, headerType) {
  if (headerType && headerType.startsWith("image/")) {
    return headerType.split(";")[0].trim();
  }
  const lower = fileUrl.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  return "image/jpeg";
}

/**
 * Download a file from Telegram's file server.
 * @param {string} fileUrl
 */
export async function downloadFile(fileUrl) {
  const res = await fetch(fileUrl);
  if (!res.ok) {
    throw new Error(`Failed to download Telegram file (${res.status})`);
  }
  const buffer = await res.arrayBuffer();
  const contentType = inferImageMimeType(fileUrl, res.headers.get("content-type"));
  return { buffer, contentType, byteLength: buffer.byteLength };
}

/**
 * Send a chat action (e.g. "typing") to show progress.
 */
export async function sendChatAction(token, chatId, action = "typing") {
  try {
    await callTelegram(token, "sendChatAction", { chat_id: chatId, action });
  } catch {
    // Non-critical UX call; ignore failures
  }
}

/**
 * Send a text message to a Telegram chat.
 */
export async function sendMessage(token, chatId, text, options = {}) {
  return callTelegram(token, "sendMessage", {
    chat_id: chatId,
    text,
    ...options,
  });
}

/**
 * Edit an existing Telegram message.
 */
export async function editMessageText(token, chatId, messageId, text, options = {}) {
  return callTelegram(token, "editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text,
    ...options,
  });
}

/**
 * Acknowledge a callback_query from an inline keyboard button.
 */
export async function answerCallbackQuery(token, callbackQueryId, text = "", showAlert = false) {
  try {
    await callTelegram(token, "answerCallbackQuery", {
      callback_query_id: callbackQueryId,
      text,
      show_alert: showAlert,
    });
  } catch {
    // Ignore expired callback queries
  }
}

/**
 * Register bot commands so Telegram shows the "/" autocomplete menu in chat.
 * @param {string} token
 * @param {Array<{command: string, description: string}>} commands
 */
export async function setMyCommands(token, commands) {
  try {
    await callTelegram(token, "setMyCommands", { commands });
  } catch {
    // Non-critical UX call
  }
}

/**
 * Send a text file as a Telegram document (used for long OCR outputs or "Send as .txt").
 */
export async function sendDocument(token, chatId, filename, content, caption = "", replyToMessageId) {
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("document", new Blob([content], { type: "text/plain;charset=utf-8" }), filename);
  if (caption) form.append("caption", caption);
  if (replyToMessageId) form.append("reply_to_message_id", String(replyToMessageId));

  const res = await fetch(`${TELEGRAM_API_BASE}/bot${token}/sendDocument`, {
    method: "POST",
    body: form,
  });
  const data = await res.json();
  if (!data.ok) {
    throw new Error(`Telegram sendDocument failed: ${data.description || res.status}`);
  }
  return data.result;
}
