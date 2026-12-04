'use strict';

/**
 * Optional Telegram notifications.
 * Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in the environment.
 * Never commit real token values to GitHub.
 */
async function send(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return { ok: false, skipped: true };
  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text }),
    });
    const json = await response.json();
    return { ok: Boolean(json.ok), error: json.description };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

module.exports = { send };
