// VibeCheck AI – Content Script v5 (Phase 3.2: Memory-safe observer)
// Fixes: narrows observer to chat panel, batches mutations, hoists constants.

(function () {
  "use strict";

  // ─── Module-level constants (created ONCE, not on every call) ────────────────

  const NOISE_PATTERNS = [
    /keepPin/i,
    /hikeepPin/i,
    /^pin(ned)?$/i,
    /^you\s+pinned/i,
    /\bkeep\s+pin\b/i,
    /^\s*src\s*$/i,
    /^\s*why\s*$/i,
  ];

  const VIBE_COLORS = {
    Happy:   "#10b981",
    Confused:"#f59e0b",
    Quiet:   "#6366f1",
  };

  // ─── State ───────────────────────────────────────────────────────────────────

  const seen        = new WeakSet(); // avoid processing same DOM node twice
  const recentTexts = new Set();     // text-fingerprint dedup (3-second window)
  let msgCount      = 0;
  let hudHost       = null;          // our own HUD host — skip it in processNode
  let hudRoot       = null;
  let dotEl         = null;
  let vibeEl        = null;
  let adviceEl      = null;

  // ─── Text-fingerprint dedup ───────────────────────────────────────────────────

  function isNewMessage(sender, text) {
    const key = `${sender}\x00${text}`;
    if (recentTexts.has(key)) return false;
    recentTexts.add(key);
    setTimeout(() => recentTexts.delete(key), 3000);
    return true;
  }

  // ─── Heuristics ──────────────────────────────────────────────────────────────

  function looksLikeMessage(el) {
    // Require a HARD Meet signal only — no loose structural guessing
    const role = el.getAttribute("role");
    if (role === "listitem" || role === "article") return true;
    if (el.hasAttribute("data-message-id")) return true;
    return false;
  }

  // ─── Extraction ──────────────────────────────────────────────────────────────

  function extractMessage(el) {
    let sender = el.dataset?.senderName?.trim() || "";

    if (!sender) {
      for (const s of el.querySelectorAll("span")) {
        const t = s.textContent.trim();
        if (t.length > 1 && t.length < 80 && !/^\d{1,2}:\d{2}/.test(t)) {
          sender = t;
          break;
        }
      }
    }

    if (!sender) sender = "Unknown";

    const full = (el.textContent || "").trim();
    let text = full.startsWith(sender)
      ? full.slice(sender.length).replace(/^[\s•·\-:]+/, "").trim()
      : full;

    if (!text || /^\d{1,2}:\d{2}/.test(text) || text === sender) return null;
    return { sender, text };
  }

  // ─── Process a single candidate element ──────────────────────────────────────

  function processElement(el) {
    if (seen.has(el)) return;
    if (!looksLikeMessage(el)) return;

    const msg = extractMessage(el);
    if (!msg) return;

    // Drop Meet UI noise before it ever reaches the AI
    if (NOISE_PATTERNS.some((re) => re.test(msg.text) || re.test(msg.sender))) return;

    seen.add(el);

    if (!isNewMessage(msg.sender, msg.text)) return;

    msgCount++;

    chrome.runtime.sendMessage({
      type:      "CHAT_MESSAGE",
      sender:    msg.sender,
      text:      msg.text,
      timestamp: new Date().toISOString(),
      url:       window.location.href,
    }, () => {
      if (chrome.runtime.lastError) {
        console.warn("[VibeCheck] sendMessage:", chrome.runtime.lastError.message);
      }
    });
  }

  // ─── Mutation batch processor ─────────────────────────────────────────────────
  //
  // All added nodes are queued and processed in a single rAF tick so we never
  // block Meet's rendering thread on heavy DOM bursts (video tile resizes etc.).
  //

  let pendingNodes = [];
  let rafScheduled = false;

  function flushNodes() {
    rafScheduled = false;
    const batch = pendingNodes;
    pendingNodes = [];

    for (const node of batch) {
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      if (node === hudHost) continue;          // skip our own HUD host

      // Check the node itself, then any message-like descendants
      processElement(node);
      node.querySelectorAll('[role="listitem"],[role="article"],[data-message-id]')
          .forEach(processElement);
    }
  }

  function scheduleFlush(node) {
    pendingNodes.push(node);
    if (!rafScheduled) {
      rafScheduled = true;
      requestAnimationFrame(flushNodes);
    }
  }

  // ─── Two-phase observer strategy ─────────────────────────────────────────────
  //
  // Phase 1: Watch <body> with NO subtree to detect when the chat panel appears.
  // Phase 2: Once the chat panel is found, observe ONLY that element (subtree).
  //          This avoids processing Meet's hundreds of video/audio DOM mutations.
  //

  let chatObserver = null;

  /** Returns the chat panel element if it's already in the DOM */
  function findChatPanel() {
    // Try explicit role="log" (Meet uses this for the chat message list)
    let el = document.querySelector('[role="log"]');
    if (el) return el;

    // Fallback: aria-label containing "chat" or "conversation"
    el = document.querySelector('[aria-label*="chat" i], [aria-label*="conversation" i]');
    if (el) return el;

    return null;
  }

  function attachChatObserver(panel) {
    if (chatObserver) return;   // already attached

    chatObserver = new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          scheduleFlush(node);
        }
      }
    });

    // Only watch the chat panel — not the whole page
    chatObserver.observe(panel, { childList: true, subtree: true });
    console.log("[VibeCheck AI] 💬 Chat panel found — narrowed observer attached.");
  }

  function startBodyObserver() {
    // Check if chat panel is already rendered
    const existing = findChatPanel();
    if (existing) {
      attachChatObserver(existing);
      return;
    }

    // Phase 1: lightweight body watcher — childList only, NO subtree
    // This fires only when direct children of <body> change (panel open/close),
    // not for every inner mutation.
    const bodyObserver = new MutationObserver(() => {
      const panel = findChatPanel();
      if (panel) {
        bodyObserver.disconnect();           // stop watching body
        attachChatObserver(panel);           // switch to chat panel
      }
    });

    bodyObserver.observe(document.body, { childList: true });
    console.log("[VibeCheck AI] 👀 Waiting for chat panel to open…");
  }

  // ─── HUD: Shadow DOM Overlay ──────────────────────────────────────────────────

  function injectHUD() {
    if (document.getElementById("vibecheck-hud-host")) return;

    hudHost = document.createElement("div");
    hudHost.id = "vibecheck-hud-host";

    Object.assign(hudHost.style, {
      position:      "fixed",
      bottom:        "0",
      left:          "0",
      zIndex:        "2147483647",
      pointerEvents: "none",
    });

    document.body.appendChild(hudHost);

    hudRoot = hudHost.attachShadow({ mode: "closed" });

    const style = document.createElement("style");
    style.textContent = `
      *, *::before, *::after {
        box-sizing: border-box; margin: 0; padding: 0;
        font-family: 'Segoe UI', system-ui, -apple-system, sans-serif;
      }

      #hud {
        position: fixed;
        bottom: 24px; left: 24px;
        z-index: 9999;
        width: 260px;
        background: rgba(13, 11, 24, 0.88);
        border: 1px solid rgba(255,255,255,0.10);
        border-radius: 16px;
        padding: 14px 16px;
        backdrop-filter: blur(14px) saturate(1.6);
        -webkit-backdrop-filter: blur(14px) saturate(1.6);
        box-shadow: 0 8px 32px rgba(0,0,0,0.55), 0 0 0 1px rgba(124,58,237,0.18);
        pointer-events: auto;
        user-select: none;
        transition: box-shadow 0.35s ease;
      }

      .hud-header {
        display: flex; align-items: center; gap: 8px; margin-bottom: 10px;
      }
      .hud-logo  { font-size: 15px; line-height: 1; }
      .hud-title {
        font-size: 10px; font-weight: 700; letter-spacing: 0.8px;
        text-transform: uppercase; color: rgba(226,217,243,0.45); flex: 1;
      }

      .hud-dot {
        width: 8px; height: 8px; border-radius: 50%;
        background: #4b5563;
        transition: background 0.4s ease; flex-shrink: 0;
      }
      .hud-dot.active { animation: pulse 1.8s ease-in-out infinite; }

      @keyframes pulse {
        0%,100% { opacity:1; transform:scale(1);    }
        50%      { opacity:.4; transform:scale(.72); }
      }

      .hud-vibe {
        font-size: 13px; font-weight: 700; color: #9ca3af;
        margin-bottom: 6px; transition: color 0.4s ease; line-height: 1.3;
      }
      .hud-advice {
        font-size: 11.5px; color: rgba(226,217,243,0.50);
        line-height: 1.5; transition: color 0.4s ease;
      }

      #hud::before {
        content: ''; position: absolute;
        top: 0; left: 16px; right: 16px;
        height: 2px; border-radius: 0 0 4px 4px;
        background: rgba(124,58,237,0.5); transition: background 0.4s ease;
      }
    `;

    const hud = document.createElement("div");
    hud.id = "hud";
    hud.innerHTML = `
      <div class="hud-header">
        <span class="hud-logo">🎯</span>
        <span class="hud-title">VibeCheck AI</span>
        <span class="hud-dot" id="hud-dot"></span>
      </div>
      <div class="hud-vibe"   id="hud-vibe">Waiting for chat…</div>
      <div class="hud-advice" id="hud-advice">Analysis will appear after the first batch.</div>
    `;

    hudRoot.appendChild(style);
    hudRoot.appendChild(hud);

    dotEl    = hudRoot.getElementById("hud-dot");
    vibeEl   = hudRoot.getElementById("hud-vibe");
    adviceEl = hudRoot.getElementById("hud-advice");

    console.log("[VibeCheck AI] 🎯 HUD injected (Shadow DOM).");
  }

  // ─── HUD updater ─────────────────────────────────────────────────────────────

  function updateHUD(vibe, advice) {
    if (!dotEl) return;

    const color = VIBE_COLORS[vibe] || "#a78bfa";
    const emoji = vibe === "Happy" ? "😄" : vibe === "Confused" ? "😕" : "🤫";

    dotEl.style.background = color;
    dotEl.classList.add("active");

    vibeEl.textContent = `${emoji}  ${vibe}`;
    vibeEl.style.color = color;

    adviceEl.textContent = advice;
    adviceEl.style.color = "rgba(226,217,243,0.72)";

    // Update accent bar ::before colour
    const accentStyle = hudRoot.getElementById("hud-accent-override") ||
      (() => {
        const s = document.createElement("style");
        s.id = "hud-accent-override";
        hudRoot.appendChild(s);
        return s;
      })();
    accentStyle.textContent = `#hud::before { background: ${color}; }`;
  }

  // ─── Background message listener ─────────────────────────────────────────────

  chrome.runtime.onMessage.addListener((message) => {
    if (message.type === "UPDATE_HUD") {
      const { vibe, advice } = message.data || {};
      if (vibe && advice) updateHUD(vibe, advice);
    }
  });

  // ─── Boot ────────────────────────────────────────────────────────────────────

  if (window.location.pathname.length > 1) {
    if (document.body) {
      injectHUD();
      startBodyObserver();
    } else {
      document.addEventListener("DOMContentLoaded", () => {
        injectHUD();
        startBodyObserver();
      });
    }
  }

})();
