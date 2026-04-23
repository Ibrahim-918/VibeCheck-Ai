// VibeCheck AI – Popup Script
// Checks whether the active tab is a Google Meet page and shows relevant stats.

"use strict";

async function init() {
  const pillEl   = document.getElementById("statusPill");
  const textEl   = document.getElementById("statusText");
  const dotEl    = pillEl.querySelector(".dot");
  const countEl  = document.getElementById("msgCount");
  const senderEl = document.getElementById("lastSender");

  // ── 1. Check if we are on a Meet page ─────────────────────────────────────
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const onMeet = tab?.url?.startsWith("https://meet.google.com/");

  if (onMeet) {
    pillEl.className = "status-pill active";
    dotEl.classList.add("pulse");
    textEl.textContent = "VibeCheck: Active";
  } else {
    pillEl.className = "status-pill inactive";
    textEl.textContent = "Not on Google Meet";
  }

  // ── 2. Pull cached stats from session storage (written by background.js) ──
  try {
    const result = await chrome.storage.session.get(["lastMessage", "totalMessages"]);

    if (result.totalMessages != null) {
      countEl.textContent = result.totalMessages;
    }

    if (result.lastMessage?.sender) {
      senderEl.textContent = result.lastMessage.sender;
    }
  } catch {
    // storage.session unavailable (Chrome < 102) – silently skip
  }
}

// Run on popup open
document.addEventListener("DOMContentLoaded", init);
