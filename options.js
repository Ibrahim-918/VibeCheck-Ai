// VibeCheck AI – Options Script (Phase 3: dual-provider)
"use strict";

const $ = (id) => document.getElementById(id);

// ─── Load saved settings ──────────────────────────────────────────────────────

async function loadSettings() {
  const data = await chrome.storage.local.get([
    "groqApiKey", "geminiApiKey", "batchSize", "silenceTimeout",
  ]);

  if (data.groqApiKey)      $("groqKey").value        = data.groqApiKey;
  if (data.geminiApiKey)    $("geminiKey").value       = data.geminiApiKey;
  if (data.batchSize)       $("batchSize").value       = data.batchSize;
  if (data.silenceTimeout)  $("silenceTimeout").value  = data.silenceTimeout;

  updateProviderStatus(data.groqApiKey, data.geminiApiKey);
}

// ─── Provider status banner ───────────────────────────────────────────────────

function updateProviderStatus(groqKey, geminiKey) {
  const chip     = $("providerChip");
  const nameEl   = $("providerName");
  const noteEl   = $("failoverNote");

  const hasGroq   = !!groqKey?.trim();
  const hasGemini = !!geminiKey?.trim();

  if (hasGroq && hasGemini) {
    chip.className = "provider-chip groq";
    chip.querySelector(".dot").classList.add("pulse");
    nameEl.textContent = "Groq (primary)";
    noteEl.textContent = "Gemini on standby as backup";
  } else if (hasGroq) {
    chip.className = "provider-chip groq";
    chip.querySelector(".dot").classList.add("pulse");
    nameEl.textContent = "Groq only";
    noteEl.textContent = "Add a Gemini key for automatic failover";
  } else if (hasGemini) {
    chip.className = "provider-chip gemini";
    chip.querySelector(".dot").classList.add("pulse");
    nameEl.textContent = "Gemini only";
    noteEl.textContent = "Add a Groq key to enable primary provider";
  } else {
    chip.className = "provider-chip none";
    chip.querySelector(".dot").classList.remove("pulse");
    nameEl.textContent = "No keys saved";
    noteEl.textContent = "";
  }
}

// ─── Save settings ────────────────────────────────────────────────────────────

async function saveSettings() {
  const groqApiKey     = $("groqKey").value.trim();
  const geminiApiKey   = $("geminiKey").value.trim();
  const batchSize      = parseInt($("batchSize").value, 10);
  const silenceTimeout = parseInt($("silenceTimeout").value, 10);

  // At least one key required
  if (!groqApiKey && !geminiApiKey) {
    showToast("error", "❌ Enter at least one API key (Groq or Gemini).");
    return;
  }
  if (geminiApiKey && !geminiApiKey.startsWith("AIza")) {
    showToast("error", "⚠️  Gemini key should start with 'AIza'.");
    return;
  }
  if (groqApiKey && !groqApiKey.startsWith("gsk_")) {
    showToast("error", "⚠️  Groq key should start with 'gsk_'.");
    return;
  }
  if (isNaN(batchSize)  || batchSize < 1) {
    showToast("error", "❌ Batch size must be at least 1."); return;
  }
  if (isNaN(silenceTimeout) || silenceTimeout < 5) {
    showToast("error", "❌ Silence timeout must be ≥ 5 seconds."); return;
  }

  await chrome.storage.local.set({ groqApiKey, geminiApiKey, batchSize, silenceTimeout });

  // Notify background worker so it picks up the new config immediately
  chrome.runtime.sendMessage({
    type: "SETTINGS_UPDATED", batchSize, silenceTimeout,
  });

  updateProviderStatus(groqApiKey, geminiApiKey);
  showToast("success", "✅ Settings saved! VibeCheck AI is ready.");
}

// ─── Toast ────────────────────────────────────────────────────────────────────

let toastTimer;
function showToast(type, message) {
  const el = $("toast");
  el.className = `toast ${type} show`;
  el.textContent = message;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 3500);
}

// ─── Toggle password visibility (works for both fields) ──────────────────────

document.querySelectorAll(".toggle-vis").forEach((btn) => {
  btn.addEventListener("click", () => {
    const input = $(btn.dataset.target);
    input.type = input.type === "password" ? "text" : "password";
    btn.textContent = input.type === "password" ? "👁" : "🙈";
  });
});

// ─── Wire up ─────────────────────────────────────────────────────────────────

$("saveBtn").addEventListener("click", saveSettings);
[$("groqKey"), $("geminiKey")].forEach((inp) =>
  inp.addEventListener("keydown", (e) => { if (e.key === "Enter") saveSettings(); })
);

document.addEventListener("DOMContentLoaded", loadSettings);
