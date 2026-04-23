// VibeCheck AI – Background Service Worker (Phase 3: Groq + Gemini Failover)
// Primary: Groq (llama-3.1-8b-instant) → Backup: Gemini (gemini-2.0-flash)

"use strict";

// ─── Config (loaded from storage, overridable via options page) ───────────────
let CONFIG = {
  batchSize: 10,          // trigger AI after this many new messages
  silenceTimeout: 60,     // trigger AI after this many seconds of silence (1 min)
};

// ─── Message Buffer ───────────────────────────────────────────────────────────
let messageBuffer = [];     // pending messages not yet sent to AI
let silenceTimer   = null;  // setTimeout handle for the quiet-period trigger
let totalMessages  = 0;     // lifetime counter

// ─── Load config from storage on startup ─────────────────────────────────────

async function loadConfig() {
  const data = await chrome.storage.local.get([
    "batchSize", "silenceTimeout", "groqApiKey", "geminiApiKey",
  ]);
  if (data.batchSize)      CONFIG.batchSize      = data.batchSize;
  if (data.silenceTimeout) CONFIG.silenceTimeout = data.silenceTimeout;

  // ── Key presence diagnostic (visible in chrome://extensions SW console) ──
  const hasGroq   = !!data.groqApiKey?.trim();
  const hasGemini = !!data.geminiApiKey?.trim();
  const activeProvider =
    hasGroq && hasGemini ? "Groq (primary) + Gemini (backup)" :
    hasGroq               ? "Groq only"   :
    hasGemini             ? "Gemini only" :
                            "⚠️  NO KEYS — open Options page!";

  console.log(
    "%c[VibeCheck AI] 🔑 Active provider on startup:",
    "color: #a78bfa; font-weight:bold;",
    activeProvider
  );
  console.log("[VibeCheck AI] Config loaded:", CONFIG);
}

loadConfig();

// ─── Shared prompt builder ────────────────────────────────────────────────────

function buildPrompt(messages) {
  const formattedMessages = messages
    .map((m, i) => `${i + 1}. [${m.sender}]: ${m.text}`)
    .join("\n");

  return `You are a meeting assistant. Analyze these chat messages from a Google Meet session:

${formattedMessages}

Return ONLY a valid JSON object (no markdown, no code fences) with exactly these two keys:
- "vibe": one of "Happy", "Confused", or "Quiet"
- "advice": a single actionable sentence of advice for the speaker (max 20 words)

Example: {"vibe":"Confused","advice":"Slow down and ask if anyone has questions about the last point."}`;
}

// ─── Parse + normalise AI response text ──────────────────────────────────────

function parseAIResponse(rawText) {
  const clean  = rawText.replace(/```json|```/gi, "").trim();
  const parsed = JSON.parse(clean);
  return {
    vibe:   String(parsed.vibe   || parsed.Vibe   || "Quiet"),
    advice: String(parsed.advice || parsed.Advice || "Keep going!"),
  };
}

// ─── Groq API call (primary) ─────────────────────────────────────────────────

/**
 * Sends a batch to Groq (llama-3.1-8b-instant).
 * Throws a typed error on rate-limit / server error so the caller can failover.
 * @param {string} apiKey
 * @param {string} prompt
 * @returns {Promise<{vibe:string, advice:string}>}
 */
async function callGroq(apiKey, prompt) {
  const endpoint = "https://api.groq.com/openai/v1/chat/completions";

  const body = {
    model: "llama-3.1-8b-instant",
    messages: [
      {
        role: "system",
        content:
          "You are a meeting assistant that analyses Google Meet chat messages and returns ONLY a raw JSON object with keys 'vibe' and 'advice'. Never use markdown fences.",
      },
      { role: "user", content: prompt },
    ],
    temperature: 0.4,
    max_tokens: 128,
  };

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  });

  // Surface rate-limit and server errors so the caller knows to failover
  if (response.status === 429 || response.status >= 500) {
    const errData = await response.json().catch(() => ({}));
    const msg = errData?.error?.message || `HTTP ${response.status}`;
    const err = new Error(`Groq ${response.status}: ${msg}`);
    err.status = response.status;
    throw err;
  }

  if (!response.ok) {
    const errData = await response.json().catch(() => ({}));
    throw new Error(`Groq error ${response.status}: ${errData?.error?.message || ""}`);
  }

  const data    = await response.json();
  const rawText = data?.choices?.[0]?.message?.content || "";
  return parseAIResponse(rawText);
}

// ─── Gemini API call (backup) ─────────────────────────────────────────────────

/**
 * Sends a batch to Gemini 2.0 Flash.
 * @param {string} apiKey
 * @param {string} prompt
 * @returns {Promise<{vibe:string, advice:string}>}
 */
async function callGemini(apiKey, prompt) {
  const endpoint =
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent" +
    `?key=${apiKey}`;

  const body = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.4,
      maxOutputTokens: 128,
    },
  };

  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const errData = await response.json().catch(() => ({}));
    throw new Error(`Gemini error ${response.status}: ${errData?.error?.message || ""}`);
  }

  const data    = await response.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
  return parseAIResponse(rawText);
}

// ─── Priority Engine: Groq → Gemini failover ─────────────────────────────────

/**
 * Sends a batch of messages to AI with automatic failover.
 * 1. Loads both keys from storage.
 * 2. Tries Groq first (if key present). On 429/5xx → failover to Gemini.
 * 3. Falls back to Gemini-only if no Groq key, or Groq-only if no Gemini key.
 *
 * @param {Array<{sender:string, text:string, timestamp:string}>} messages
 * @returns {Promise<{vibe:string, advice:string} | null>}
 */
async function analyzeChatBatch(messages) {
  // ── Retrieve BOTH keys from storage ──────────────────────────────────────
  const stored = await chrome.storage.local.get(["groqApiKey", "geminiApiKey"]);

  // Defensive: treat whitespace-only strings as absent
  const groqApiKey   = (stored.groqApiKey   || "").trim();
  const geminiApiKey = (stored.geminiApiKey || "").trim();

  const hasGroq   = groqApiKey.length > 0;
  const hasGemini = geminiApiKey.length > 0;

  // ── Diagnostic log — always visible in the service worker console ─────────
  console.log(
    "%c[VibeCheck AI] 🔑 Provider check →",
    "color: #818cf8; font-weight:bold;",
    `Groq key: ${hasGroq ? "✅ present" : "❌ missing"} |`,
    `Gemini key: ${hasGemini ? "✅ present" : "❌ missing"}`
  );

  if (!hasGroq && !hasGemini) {
    console.warn(
      "%c[VibeCheck AI] ⚠️  No API key found. Open Options to add your Groq or Gemini key.",
      "color: #f59e0b; font-weight:bold;"
    );
    return null;
  }

  const prompt = buildPrompt(messages);

  // ── Primary: Groq ────────────────────────────────────────────────────────
  if (hasGroq) {
    try {
      const result = await callGroq(groqApiKey, prompt);
      console.log(
        "%c[VibeCheck AI] ⚡ Groq responded successfully.",
        "color: #34d399; font-weight:bold;"
      );
      return result;
    } catch (groqErr) {
      const isFailoverErr = groqErr.status === 429 || groqErr.status >= 500;

      console.warn(
        `%c[VibeCheck AI] ⚠️  Groq failed (${groqErr.message}).`,
        "color: #f59e0b; font-weight:bold;"
      );

      // ── Auto-switch to Gemini on rate-limit / server error ─────────────
      if (isFailoverErr && hasGemini) {
        try {
          const result = await callGemini(geminiApiKey, prompt);
          console.log(
            "%cVibeCheck: Groq failed, successfully switched to Gemini backup.",
            "color: #38bdf8; font-weight:bold;"
          );
          return result;
        } catch (geminiErr) {
          console.error("[VibeCheck AI] Gemini backup also failed:", geminiErr.message);
          return null;
        }
      }

      // Non-failover error (bad key, malformed response, etc.)
      if (!isFailoverErr) {
        console.error("[VibeCheck AI] Groq call failed with a non-retriable error.");
        return null;
      }

      // Groq rate-limited but no Gemini key available
      console.error("[VibeCheck AI] Groq rate-limited and no Gemini backup key is set.");
      return null;
    }
  }

  // ── Gemini-only fallback (no Groq key configured) ────────────────────────
  if (hasGemini) {
    try {
      const result = await callGemini(geminiApiKey, prompt);
      console.log(
        "%c[VibeCheck AI] ✨ Gemini responded successfully (Groq key not configured).",
        "color: #38bdf8; font-weight:bold;"
      );
      return result;
    } catch (geminiErr) {
      console.error("[VibeCheck AI] Gemini call failed:", geminiErr.message);
      return null;
    }
  }

  return null;
}

// ─── Vibe emoji map ───────────────────────────────────────────────────────────

const VIBE_EMOJI = { Happy: "😄", Confused: "😕", Quiet: "🤫" };
const VIBE_COLOR = { Happy: "#10b981", Confused: "#f59e0b", Quiet: "#6366f1" };

// ─── Run a VibeCheck ──────────────────────────────────────────────────────────

async function runVibeCheck(reason) {
  if (messageBuffer.length === 0) return;

  const batch = [...messageBuffer];
  messageBuffer = [];          // clear buffer immediately so new messages queue separately
  clearTimeout(silenceTimer);
  silenceTimer = null;

  console.log(
    `%c[VibeCheck AI] 🔍 Analysing ${batch.length} message(s) [trigger: ${reason}]…`,
    "color: #818cf8; font-weight: bold;"
  );

  const result = await analyzeChatBatch(batch);
  if (!result) return;

  const emoji = VIBE_EMOJI[result.vibe] ?? "💬";
  const color = VIBE_COLOR[result.vibe] ?? "#a78bfa";

  console.log(
    `%c[VibeCheck AI] ${emoji} VIBE CHECK RESULT`,
    `color: ${color}; font-size: 14px; font-weight: bold;`
  );
  console.log(
    `%c  Vibe:   ${result.vibe}\n  Advice: ${result.advice}`,
    `color: ${color};`
  );
  console.log(
    `%c  ↳ Based on ${batch.length} message(s):`,
    "color: rgba(255,255,255,0.4); font-size: 11px;"
  );
  batch.forEach((m) =>
    console.log(`%c    [${m.sender}] ${m.text}`, "color: rgba(255,255,255,0.3); font-size: 11px;")
  );

  // Persist to session storage so the popup / HUD can read it
  await chrome.storage.session
    .set({
      lastVibe: result.vibe,
      lastAdvice: result.advice,
      lastVibeTimestamp: new Date().toISOString(),
      totalMessages,
    })
    .catch(() => {});

  // Push result live to the content-script HUD on the active Meet tab
  try {
    const [tab] = await chrome.tabs.query({ active: true, url: "https://meet.google.com/*" });
    if (tab?.id) {
      chrome.tabs.sendMessage(tab.id, {
        type: "UPDATE_HUD",
        data: { vibe: result.vibe, advice: result.advice },
      });
    }
  } catch (_) { /* tab may not be available — HUD will stay on last result */ }
}

// ─── Arm (or reset) the silence timer ────────────────────────────────────────

function armSilenceTimer() {
  clearTimeout(silenceTimer);
  silenceTimer = setTimeout(
    () => runVibeCheck("silence"),
    CONFIG.silenceTimeout * 1000
  );
}

// ─── Message Listener ─────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((message, _senderTab, sendResponse) => {

  // ── Settings updated from options page ────────────────────────────────────
  if (message.type === "SETTINGS_UPDATED") {
    if (message.batchSize)      CONFIG.batchSize      = message.batchSize;
    if (message.silenceTimeout) CONFIG.silenceTimeout = message.silenceTimeout;
    console.log("[VibeCheck AI] Config updated:", CONFIG);
    sendResponse({ status: "ok" });
    return false;
  }

  // ── New chat message from content script ──────────────────────────────────
  if (message.type !== "CHAT_MESSAGE") return false;

  const { sender: senderName, text, timestamp } = message;
  totalMessages++;

  const entry = { sender: senderName, text, timestamp, id: totalMessages };

  // Structured raw-message log
  console.log(
    `%c[VibeCheck AI] 💬 #${totalMessages}`,
    "color: #7c3aed; font-weight: bold;",
    `\n  🕐 ${timestamp}`,
    `\n  👤 ${senderName}`,
    `\n  📝 ${text}`
  );

  // Persist latest message for popup badge
  chrome.storage.session
    .set({ lastMessage: entry, totalMessages })
    .catch(() => {});

  // Add to analysis buffer
  messageBuffer.push(entry);

  // Trigger: enough messages accumulated?
  if (messageBuffer.length >= CONFIG.batchSize) {
    runVibeCheck("batch-size");
  } else {
    console.log(
      `%c[VibeCheck AI] ⏳ Waiting for more data… (${messageBuffer.length}/${CONFIG.batchSize} msgs, silence resets in ${CONFIG.silenceTimeout}s)`,
      "color: #818cf8;"
    );
    armSilenceTimer();
  }

  sendResponse({ status: "ok", id: totalMessages });
  return true;
});

// ─── Lifecycle ────────────────────────────────────────────────────────────────

chrome.runtime.onInstalled.addListener(({ reason }) => {
  console.log(
    `%c[VibeCheck AI] Extension installed (reason: ${reason})`,
    "color: #059669; font-weight: bold;"
  );

  // Open options page on first install so user can enter their API key
  if (reason === "install") {
    chrome.runtime.openOptionsPage();
  }
});

chrome.runtime.onStartup.addListener(() => {
  loadConfig();
  console.log("%c[VibeCheck AI] 🚀 Background service worker started.", "color: #059669; font-weight:bold;");
});

console.log("%c[VibeCheck AI] 🚀 Background service worker initialised.", "color: #7c3aed; font-weight: bold;");
