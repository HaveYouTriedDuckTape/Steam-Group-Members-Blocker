// ==UserScript==
// @name         Steam Group Members Blocker
// @namespace    https://github.com/HaveYouTriedDuckTape/steam-group-blocker-userscript
// @version      1.0.0
// @description  Block or unblock members of any public Steam group directly from your browser (Dry-Run, Whitelist, Pause/Resume, Rate-Limiting, Circuit-Breaker, and Multi-Tab-safe Resume Cache).
// @author       HaveYouTriedDuckTape
// @license      MIT
// @homepageURL  https://github.com/HaveYouTriedDuckTape/steam-group-blocker-userscript
// @supportURL   https://github.com/HaveYouTriedDuckTape/steam-group-blocker-userscript/issues
// @updateURL    https://raw.githubusercontent.com/HaveYouTriedDuckTape/steam-group-blocker-userscript/main/steam-group-blocker.user.js
// @downloadURL  https://raw.githubusercontent.com/HaveYouTriedDuckTape/steam-group-blocker-userscript/main/steam-group-blocker.user.js
// @match        https://steamcommunity.com/groups/*
// @match        https://steamcommunity.com/gid/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// @run-at       document-idle
// ==/UserScript==

(function () {
  "use strict";

  // Do not run inside iframes or inject the panel twice
  if (window.top !== window.self) return;
  if (document.getElementById("sgb-panel")) return;

  // ===========================================================================
  // Configuration & Constants
  // ===========================================================================

  const STORAGE_KEYS = {
    STATE: "sgb_processed_state_v1",
    WHITELIST: "sgb_whitelist_v1",
    SETTINGS: "sgb_settings_v1",
  };

  const ALLOWED_HOSTS = new Set(["steamcommunity.com", "www.steamcommunity.com"]);
  const RETRYABLE_HTTP = new Set([429, 500, 502, 503, 504]);

  const REQUEST_TIMEOUT_MS = 20_000;
  const MAX_RETRIES = 3;
  const BASE_BACKOFF_MS = 1_000;
  const PAGE_FETCH_DELAY_MS = 350;
  const STATE_FLUSH_INTERVAL = 20;

  // Circuit-breaker thresholds
  const BREAKER_FAIL_STREAK = 10;
  const BREAKER_WINDOW_SIZE = 10;
  const BREAKER_ERROR_RATE = 0.5;

  /**
   * Extracts the canonical Steam group URL from the current page path.
   * Works on group root pages and sub-pages (e.g. /groups/<slug>/members).
   */
  function getCanonicalGroupUrl() {
    const parts = window.location.pathname.split("/").filter(Boolean);
    if (parts.length < 2) return null;
    const type = parts[0].toLowerCase();
    const slug = parts[1];
    if (type !== "groups" && type !== "gid") return null;
    if (type === "gid" && !/^\d+$/.test(slug)) return null;
    return `https://steamcommunity.com/${type}/${slug}`;
  }

  const GROUP_URL = getCanonicalGroupUrl();
  if (!GROUP_URL) return;

  // ===========================================================================
  // Steam Session & Persistence Helpers
  // ===========================================================================

  /** Returns the page global object (`unsafeWindow` in sandboxed managers, else `window`). */
  function getPageWindow() {
    return typeof unsafeWindow !== "undefined" ? unsafeWindow : window;
  }

  /** Reads the CSRF token (`sessionid`) from cookies or Steam's page globals. */
  function getSessionId() {
    const match = document.cookie.match(/(?:^|;\s*)sessionid=([^;]+)/);
    if (match && match[1]) return decodeURIComponent(match[1]);
    try {
      const pw = getPageWindow();
      if (pw && pw.g_sessionID) return String(pw.g_sessionID);
    } catch {
      // Ignore sandbox access errors
    }
    return null;
  }

  /**
   * Reads the logged-in user's SteamID64 from Steam's page globals.
   * Steam sets `g_steamID = false` when logged out, making this reliable for
   * both login verification and self-block protection.
   */
  function getOwnSteamId() {
    try {
      const pw = getPageWindow();
      const sid = pw ? pw.g_steamID : null;
      if (sid && /^\d{16,20}$/.test(String(sid))) return String(sid);
    } catch {
      // Ignore sandbox access errors
    }
    return null;
  }

  /** Loads the persisted map `{ [steamid64]: "block" | "unblock" }`. */
  function loadStateMap() {
    const clean = Object.create(null);
    try {
      const raw = GM_getValue(STORAGE_KEYS.STATE, "{}");
      const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (parsed && typeof parsed === "object") {
        for (const [k, v] of Object.entries(parsed)) {
          if (/^\d{16,20}$/.test(k) && (v === "block" || v === "unblock")) {
            clean[k] = v;
          }
        }
      }
    } catch {
      // Return empty map on corrupted storage
    }
    return clean;
  }

  /**
   * Merges a delta of newly processed IDs into the latest persisted state map.
   * Prevents parallel tabs from overwriting each other's progress.
   */
  function mergeAndSaveState(deltaMap) {
    const entries = Object.entries(deltaMap);
    if (entries.length === 0) return;
    try {
      const latest = loadStateMap();
      for (const [sid, action] of entries) {
        latest[sid] = action;
      }
      GM_setValue(STORAGE_KEYS.STATE, JSON.stringify(latest));
    } catch (err) {
      console.error("[SGB] Failed to persist resume state:", err);
    }
  }

  function clearStateMap() {
    try {
      GM_setValue(STORAGE_KEYS.STATE, "{}");
    } catch (err) {
      console.error("[SGB] Failed to clear resume state:", err);
    }
  }

  function loadSettings() {
    const defaults = { mode: "block", delayMs: 750, resume: true };
    try {
      const raw = GM_getValue(STORAGE_KEYS.SETTINGS, "{}");
      const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
      return {
        mode: parsed?.mode === "unblock" ? "unblock" : "block",
        delayMs: Math.max(250, parseInt(parsed?.delayMs, 10) || 750),
        resume: typeof parsed?.resume === "boolean" ? parsed.resume : true,
      };
    } catch {
      return defaults;
    }
  }

  function saveSettings(settings) {
    try {
      GM_setValue(STORAGE_KEYS.SETTINGS, JSON.stringify(settings));
    } catch {
      // Ignore storage errors for non-critical UI preferences
    }
  }

  /** Parses whitespace/comma/semicolon-separated SteamID64 entries. */
  function parseWhitelist(rawText) {
    const ids = new Set();
    for (const token of String(rawText || "").split(/[\s,;]+/)) {
      const cleaned = token.trim();
      if (/^\d{16,20}$/.test(cleaned)) ids.add(cleaned);
    }
    return ids;
  }

  // ===========================================================================
  // Timing, Pause/Abort Signals, Retry-After & XML Parsing
  // ===========================================================================

  function makeAbortError() {
    return new DOMException("Aborted", "AbortError");
  }

  /** Abortable sleep without leaking timers or event listeners. */
  function sleepAbortable(ms, signal) {
    if (ms <= 0) return Promise.resolve();
    if (signal?.aborted) return Promise.reject(makeAbortError());

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);

      function onAbort() {
        clearTimeout(timer);
        reject(makeAbortError());
      }

      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * Creates a per-request AbortSignal that aborts on either user cancellation
   * or `timeoutMs`. Always call `cleanup()` in a `finally` block.
   */
  function createRequestSignal(userSignal, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new DOMException("Request timed out", "TimeoutError"));
    }, timeoutMs);

    function onUserAbort() {
      clearTimeout(timer);
      controller.abort(makeAbortError());
    }

    if (userSignal?.aborted) {
      onUserAbort();
    } else {
      userSignal?.addEventListener("abort", onUserAbort, { once: true });
    }

    return {
      signal: controller.signal,
      cleanup() {
        clearTimeout(timer);
        userSignal?.removeEventListener("abort", onUserAbort);
      },
    };
  }

  /** Parses HTTP `Retry-After` (seconds or HTTP-date) into milliseconds. */
  function parseRetryAfterMs(headerVal) {
    if (!headerVal) return null;
    const trimmed = headerVal.trim();
    const secs = Number(trimmed);
    if (!Number.isNaN(secs) && Number.isFinite(secs)) {
      return Math.min(120_000, Math.max(1_000, secs * 1_000));
    }
    const ts = Date.parse(trimmed);
    if (!Number.isNaN(ts)) {
      return Math.min(120_000, Math.max(1_000, ts - Date.now()));
    }
    return null;
  }

  function computeBackoffMs(attempt, retryAfterHeader) {
    const ra = parseRetryAfterMs(retryAfterHeader);
    if (ra !== null) return ra;
    const exp = BASE_BACKOFF_MS * Math.pow(2, Math.max(0, attempt - 1));
    const jitter = Math.random() * exp * 0.25;
    return Math.min(60_000, exp + jitter);
  }

  /**
   * Parses a Steam `/memberslistxml/` response page.
   * Detects XML parser errors and Steam's `<error>` element.
   */
  function parseMembersXml(xmlText, fallbackPage) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlText, "application/xml");

    if (doc.querySelector("parsererror")) {
      throw new Error(
        `Invalid XML on page ${fallbackPage} (possible rate-limit or HTML error page).`
      );
    }

    const errNode = doc.querySelector("error");
    if (errNode && errNode.textContent?.trim()) {
      throw new Error(`Steam XML error: ${errNode.textContent.trim()}`);
    }

    const totalPages = Math.max(
      1,
      parseInt(doc.querySelector("totalPages")?.textContent || "1", 10) || 1
    );
    const currentPage = Math.max(
      1,
      parseInt(doc.querySelector("currentPage")?.textContent || String(fallbackPage), 10) ||
        fallbackPage
    );
    const hasNextLink = Boolean(doc.querySelector("nextPageLink")?.textContent?.trim());

    const ids = [];
    for (const node of doc.querySelectorAll("members > steamID64")) {
      const sid = (node.textContent || "").trim();
      if (/^\d{16,20}$/.test(sid)) ids.push(sid);
    }

    const hasNext = hasNextLink || (currentPage < totalPages && ids.length > 0);
    return { ids, totalPages, currentPage, hasNext };
  }

  // ===========================================================================
  // Steam API Calls (Same-Origin fetch)
  // ===========================================================================

  class AuthExpiredError extends Error {
    constructor(msg) {
      super(msg);
      this.name = "AuthExpiredError";
    }
  }

  /** Fetches and parses a single XML member list page with timeout & retries. */
  async function fetchMembersPage(page, userSignal, onStatus) {
    const url = `${GROUP_URL}/memberslistxml/?xml=1&p=${page}`;

    for (let attempt = 1; attempt <= MAX_RETRIES + 1; attempt++) {
      if (userSignal.aborted) throw makeAbortError();

      const req = createRequestSignal(userSignal, REQUEST_TIMEOUT_MS);
      let resp;
      try {
        resp = await fetch(url, {
          method: "GET",
          credentials: "same-origin",
          signal: req.signal,
        });
      } catch (err) {
        if (userSignal.aborted) throw makeAbortError();
        if (attempt > MAX_RETRIES) {
          throw new Error(`Network/timeout error on page ${page}: ${err.message || err}`);
        }
        const waitMs = computeBackoffMs(attempt, null);
        onStatus(`Network/timeout (page ${page}) – retrying in ${(waitMs / 1000).toFixed(1)}s`);
        await sleepAbortable(waitMs, userSignal);
        continue;
      } finally {
        req.cleanup();
      }

      // Ensure redirects stayed on steamcommunity.com
      if (resp.url) {
        try {
          const finalHost = new URL(resp.url).hostname.toLowerCase();
          if (!ALLOWED_HOSTS.has(finalHost)) {
            throw new Error(`Unexpected redirect to external host: ${finalHost}`);
          }
        } catch (urlErr) {
          if (String(urlErr.message || "").startsWith("Unexpected redirect")) throw urlErr;
        }
      }

      if (resp.ok) {
        const text = await resp.text();
        try {
          return parseMembersXml(text, page);
        } catch (parseErr) {
          if (attempt > MAX_RETRIES) throw parseErr;
          const waitMs = computeBackoffMs(attempt, null);
          onStatus(`XML error (page ${page}) – retrying in ${(waitMs / 1000).toFixed(1)}s`);
          await sleepAbortable(waitMs, userSignal);
          continue;
        }
      }

      if (!RETRYABLE_HTTP.has(resp.status) || attempt > MAX_RETRIES) {
        throw new Error(`HTTP ${resp.status} while fetching page ${page}`);
      }

      const waitMs = computeBackoffMs(attempt, resp.headers.get("Retry-After"));
      onStatus(`HTTP ${resp.status} (page ${page}) – waiting ${(waitMs / 1000).toFixed(1)}s`);
      await sleepAbortable(waitMs, userSignal);
    }

    throw new Error(`Failed to fetch page ${page} after ${MAX_RETRIES + 1} attempts.`);
  }

  /**
   * Sends a BlockUserAjax POST request for a single SteamID64.
   * Handles per-request timeouts, login redirects, EResult 21 (NotLoggedOn),
   * and EResult 84 (RateLimitExceeded).
   */
  async function postBlockAction(steamid, mode, sessionId, userSignal, onStatus) {
    const url = "https://steamcommunity.com/actions/BlockUserAjax";
    const body = new URLSearchParams({
      sessionID: sessionId,
      steamid: String(steamid),
      block: mode === "block" ? "1" : "0",
      ajax: "1",
      json: "1",
    });

    for (let attempt = 1; attempt <= MAX_RETRIES + 1; attempt++) {
      if (userSignal.aborted) throw makeAbortError();

      const req = createRequestSignal(userSignal, REQUEST_TIMEOUT_MS);
      let resp;
      try {
        resp = await fetch(url, {
          method: "POST",
          credentials: "same-origin",
          redirect: "manual", // Prevent silent redirect to /login
          headers: {
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
            "X-Requested-With": "XMLHttpRequest",
            Accept: "application/json, text/javascript, */*; q=0.01",
          },
          body,
          signal: req.signal,
        });
      } catch (err) {
        if (userSignal.aborted) throw makeAbortError();
        if (attempt > MAX_RETRIES) return false;
        const waitMs = computeBackoffMs(attempt, null);
        onStatus(`Network/timeout (${steamid}) – retrying in ${(waitMs / 1000).toFixed(1)}s`);
        await sleepAbortable(waitMs, userSignal);
        continue;
      } finally {
        req.cleanup();
      }

      // With redirect: "manual", a redirect to /login yields type === "opaqueredirect"
      if (resp.type === "opaqueredirect" || (resp.status >= 300 && resp.status < 400)) {
        throw new AuthExpiredError(
          "Redirect detected – your Steam session has expired. Please reload and log in again."
        );
      }

      if (resp.ok) {
        let data;
        try {
          data = await resp.json();
        } catch {
          return false;
        }
        const s = data?.success;
        if (s === true || s === 1 || s === "1" || String(s).toLowerCase() === "true") {
          return true;
        }
        if (s === 21 || s === "21") {
          throw new AuthExpiredError(
            "Steam returned EResult 21 (NotLoggedOn). Please reload and log in again."
          );
        }
        if ((s === 84 || s === "84") && attempt <= MAX_RETRIES) {
          const waitMs = computeBackoffMs(attempt, resp.headers.get("Retry-After"));
          onStatus(`Steam rate limit (EResult 84) – cooling down ${(waitMs / 1000).toFixed(1)}s`);
          await sleepAbortable(waitMs, userSignal);
          continue;
        }
        return false;
      }

      if (!RETRYABLE_HTTP.has(resp.status) || attempt > MAX_RETRIES) {
        return false;
      }

      const waitMs = computeBackoffMs(attempt, resp.headers.get("Retry-After"));
      onStatus(`HTTP ${resp.status} – cooling down ${(waitMs / 1000).toFixed(1)}s`);
      await sleepAbortable(waitMs, userSignal);
    }

    return false;
  }

  // ===========================================================================
  // UI Panel (Safe DOM construction, no innerHTML)
  // ===========================================================================

  function createPanel(initialSettings) {
    const root = document.createElement("div");
    root.id = "sgb-panel";
    Object.assign(root.style, {
      position: "fixed",
      right: "16px",
      bottom: "16px",
      width: "335px",
      background: "#1b2838",
      color: "#c7d5e0",
      border: "1px solid #66c0f4",
      borderRadius: "6px",
      boxShadow: "0 8px 24px rgba(0, 0, 0, 0.55)",
      fontFamily: "Arial, Helvetica, sans-serif",
      fontSize: "12px",
      zIndex: "999999",
      overflow: "hidden",
    });

    // Collapsible header
    const header = document.createElement("div");
    Object.assign(header.style, {
      display: "flex",
      justifyContent: "space-between",
      alignItems: "center",
      padding: "8px 10px",
      background: "#171a21",
      cursor: "pointer",
      userSelect: "none",
      fontWeight: "bold",
      color: "#66c0f4",
    });
    const titleSpan = document.createElement("span");
    titleSpan.textContent = "Steam Group Blocker";
    const toggleSpan = document.createElement("span");
    toggleSpan.textContent = "−";
    header.append(titleSpan, toggleSpan);

    const body = document.createElement("div");
    Object.assign(body.style, {
      padding: "10px",
      display: "flex",
      flexDirection: "column",
      gap: "8px",
    });

    header.addEventListener("click", () => {
      const hidden = body.style.display === "none";
      body.style.display = hidden ? "flex" : "none";
      toggleSpan.textContent = hidden ? "−" : "+";
    });

    function makeRow(labelText, control) {
      const row = document.createElement("label");
      Object.assign(row.style, {
        display: "flex",
        justifyContent: "space-between",
        alignItems: "center",
        gap: "8px",
      });
      const lbl = document.createElement("span");
      lbl.textContent = labelText;
      row.append(lbl, control);
      return row;
    }

    function styleInput(el, width = "115px") {
      Object.assign(el.style, {
        width,
        background: "#2a475e",
        color: "#ffffff",
        border: "1px solid #4b6b82",
        borderRadius: "3px",
        padding: "3px 6px",
        fontSize: "12px",
        boxSizing: "border-box",
      });
      return el;
    }

    // Mode selector
    const modeSelect = styleInput(document.createElement("select"));
    for (const [val, txt] of [
      ["block", "Block"],
      ["unblock", "Unblock"],
    ]) {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = txt;
      modeSelect.appendChild(opt);
    }
    modeSelect.value = initialSettings.mode;

    // Max targets per run
    const maxInput = styleInput(document.createElement("input"));
    maxInput.type = "number";
    maxInput.min = "0";
    maxInput.value = "0";
    maxInput.title = "0 = process all new members";

    // Delay between requests (ms)
    const delayInput = styleInput(document.createElement("input"));
    delayInput.type = "number";
    delayInput.min = "250";
    delayInput.step = "100";
    delayInput.value = String(initialSettings.delayMs);

    // Checkboxes
    const dryRunCheck = document.createElement("input");
    dryRunCheck.type = "checkbox";
    dryRunCheck.checked = true; // Always start safely in Dry-Run

    const resumeCheck = document.createElement("input");
    resumeCheck.type = "checkbox";
    resumeCheck.checked = initialSettings.resume;

    // Collapsible whitelist section
    const wlDetails = document.createElement("details");
    const wlSummary = document.createElement("summary");
    wlSummary.textContent = "Whitelist (protected SteamID64s)";
    Object.assign(wlSummary.style, {
      cursor: "pointer",
      color: "#66c0f4",
      userSelect: "none",
    });

    const wlArea = styleInput(document.createElement("textarea"), "100%");
    wlArea.rows = 3;
    wlArea.placeholder = "One SteamID64 per line (or comma-separated)";
    wlArea.value = String(GM_getValue(STORAGE_KEYS.WHITELIST, ""));
    Object.assign(wlArea.style, { marginTop: "4px", resize: "vertical" });
    wlArea.addEventListener("change", () => {
      GM_setValue(STORAGE_KEYS.WHITELIST, wlArea.value);
    });
    wlDetails.append(wlSummary, wlArea);

    // Progress bar
    const barOuter = document.createElement("div");
    Object.assign(barOuter.style, {
      width: "100%",
      height: "8px",
      background: "#171a21",
      borderRadius: "4px",
      overflow: "hidden",
    });
    const barInner = document.createElement("div");
    Object.assign(barInner.style, {
      width: "0%",
      height: "100%",
      background: "#66c0f4",
      transition: "width 0.15s ease",
    });
    barOuter.appendChild(barInner);

    // Status & counters
    const statusText = document.createElement("div");
    statusText.textContent = "Ready (Dry-Run enabled).";
    Object.assign(statusText.style, {
      color: "#8f98a0",
      minHeight: "30px",
      lineHeight: "1.35",
    });

    const statsText = document.createElement("div");
    statsText.textContent = "OK: 0 | Failed: 0 | Skipped: 0";
    Object.assign(statsText.style, { fontWeight: "bold", color: "#ffffff" });

    // Action buttons
    const btnRow = document.createElement("div");
    Object.assign(btnRow.style, { display: "flex", gap: "6px" });

    function makeButton(text, bg) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = text;
      Object.assign(btn.style, {
        flex: "1",
        padding: "6px 8px",
        background: bg,
        color: "#ffffff",
        border: "none",
        borderRadius: "3px",
        cursor: "pointer",
        fontWeight: "bold",
        fontSize: "12px",
      });
      return btn;
    }

    const startBtn = makeButton("Start", "#5c7e10");
    const pauseBtn = makeButton("Pause", "#b87a14");
    const stopBtn = makeButton("Stop", "#8b2c2c");
    pauseBtn.disabled = true;
    pauseBtn.style.opacity = "0.5";
    stopBtn.disabled = true;
    stopBtn.style.opacity = "0.5";

    const resetBtn = makeButton("Clear Resume Cache", "#2a475e");

    btnRow.append(startBtn, pauseBtn, stopBtn);
    body.append(
      makeRow("Mode:", modeSelect),
      makeRow("Max targets (0 = all):", maxInput),
      makeRow("Delay per request (ms):", delayInput),
      makeRow("Dry-Run (preview only):", dryRunCheck),
      makeRow("Resume (skip processed):", resumeCheck),
      wlDetails,
      barOuter,
      statsText,
      statusText,
      btnRow,
      resetBtn
    );

    root.append(header, body);
    document.body.appendChild(root);

    return {
      modeSelect,
      maxInput,
      delayInput,
      dryRunCheck,
      resumeCheck,
      wlArea,
      barInner,
      statusText,
      statsText,
      startBtn,
      pauseBtn,
      stopBtn,
      resetBtn,
    };
  }

  // ===========================================================================
  // Main Controller
  // ===========================================================================

  const ui = createPanel(loadSettings());
  let activeController = null;
  let isLiveRunActive = false;
  let isPaused = false;

  function onBeforeUnload(event) {
    if (isLiveRunActive) {
      event.preventDefault();
      event.returnValue = "";
    }
  }

  function setRunning(running, isLive = false) {
    isLiveRunActive = running && isLive;
    isPaused = false;
    ui.pauseBtn.textContent = "Pause";

    if (isLiveRunActive) {
      window.addEventListener("beforeunload", onBeforeUnload);
    } else {
      window.removeEventListener("beforeunload", onBeforeUnload);
    }

    ui.startBtn.disabled = running;
    ui.startBtn.style.opacity = running ? "0.5" : "1";
    ui.pauseBtn.disabled = !running;
    ui.pauseBtn.style.opacity = running ? "1" : "0.5";
    ui.stopBtn.disabled = !running;
    ui.stopBtn.style.opacity = running ? "1" : "0.5";
    ui.modeSelect.disabled = running;
    ui.maxInput.disabled = running;
    ui.delayInput.disabled = running;
    ui.dryRunCheck.disabled = running;
    ui.resumeCheck.disabled = running;
    ui.wlArea.disabled = running;
    ui.resetBtn.disabled = running;
  }

  function setStatus(msg) {
    ui.statusText.textContent = msg;
  }

  function setProgress(done, total) {
    const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
    ui.barInner.style.width = `${pct}%`;
  }

  async function waitWhilePaused(signal) {
    while (isPaused) {
      await sleepAbortable(200, signal);
    }
  }

  ui.resetBtn.addEventListener("click", () => {
    if (window.confirm("Clear all saved resume progress?")) {
      clearStateMap();
      setStatus("Resume cache cleared.");
    }
  });

  ui.pauseBtn.addEventListener("click", () => {
    if (!activeController) return;
    isPaused = !isPaused;
    ui.pauseBtn.textContent = isPaused ? "Resume" : "Pause";
    if (isPaused) setStatus("Paused. Click Resume to continue.");
  });

  ui.stopBtn.addEventListener("click", () => {
    if (activeController) {
      isPaused = false;
      setStatus("Stopping …");
      activeController.abort();
    }
  });

  ui.startBtn.addEventListener("click", async () => {
    const mode = ui.modeSelect.value === "unblock" ? "unblock" : "block";
    const dryRun = ui.dryRunCheck.checked;
    const useResume = ui.resumeCheck.checked;
    const maxTargets = Math.max(0, parseInt(ui.maxInput.value, 10) || 0);
    const delayMs = Math.max(250, parseInt(ui.delayInput.value, 10) || 750);

    // Persist preferences & whitelist before starting
    saveSettings({ mode, delayMs, resume: useResume });
    GM_setValue(STORAGE_KEYS.WHITELIST, ui.wlArea.value);
    const protectedIds = parseWhitelist(ui.wlArea.value);

    const sessionId = getSessionId();
    const ownSteamId = getOwnSteamId();
    if (ownSteamId) protectedIds.add(ownSteamId);

    // Require an active Steam login for live runs
    if (!dryRun && (!sessionId || !ownSteamId)) {
      setStatus("Not logged into Steam. Please log in first or enable Dry-Run.");
      return;
    }

    // Safety confirmation for live runs
    if (!dryRun) {
      const actionVerb = mode === "block" ? "BLOCK" : "UNBLOCK";
      const limitInfo = maxTargets > 0 ? `up to ${maxTargets}` : "all new";
      if (!window.confirm(`Start LIVE run to ${actionVerb} ${limitInfo} members of this group?`)) {
        return;
      }
    }

    activeController = new AbortController();
    const { signal } = activeController;
    setRunning(true, !dryRun);
    setProgress(0, 1);

    const initialStateMap = loadStateMap();
    const pendingDelta = Object.create(null);
    let dirtyWrites = 0;

    let skippedKnown = 0;
    let skippedProtected = 0;
    let ok = 0;
    let err = 0;
    let failStreak = 0;
    const recentOutcomes = [];

    const updateStats = () => {
      ui.statsText.textContent = `OK: ${ok} | Failed: ${err} | Skipped: ${
        skippedKnown + skippedProtected
      }`;
    };

    try {
      // --- Phase 1: Fetch member list XML pages ---
      const seen = new Set();
      const targets = [];
      let page = 1;
      let totalPages = 1;

      while (true) {
        await waitWhilePaused(signal);
        setStatus(`Fetching member list: page ${page}/${totalPages} …`);
        const res = await fetchMembersPage(page, signal, setStatus);
        totalPages = res.totalPages;

        for (const sid of res.ids) {
          if (seen.has(sid)) continue;
          seen.add(sid);

          if (protectedIds.has(sid)) {
            skippedProtected++;
            continue;
          }
          if (useResume && initialStateMap[sid] === mode) {
            skippedKnown++;
            continue;
          }
          targets.push(sid);
          if (maxTargets > 0 && targets.length >= maxTargets) break;
        }

        setProgress(page, totalPages);
        updateStats();

        if (
          !res.hasNext ||
          page >= totalPages ||
          (maxTargets > 0 && targets.length >= maxTargets)
        ) {
          break;
        }
        page++;
        await sleepAbortable(PAGE_FETCH_DELAY_MS, signal);
      }

      if (targets.length === 0) {
        setProgress(1, 1);
        setStatus(`No new targets found (skipped: ${skippedKnown + skippedProtected}).`);
        return;
      }

      if (dryRun) {
        setProgress(1, 1);
        setStatus(
          `DRY RUN complete: ${targets.length} account(s) would be ${
            mode === "block" ? "blocked" : "unblocked"
          } (skipped: ${skippedKnown + skippedProtected}).`
        );
        return;
      }

      // --- Phase 2: Sequential Block / Unblock with Jitter & Circuit-Breaker ---
      setProgress(0, targets.length);

      for (let i = 0; i < targets.length; i++) {
        await waitWhilePaused(signal);
        const sid = targets[i];
        setStatus(
          `${mode === "block" ? "Blocking" : "Unblocking"} ${i + 1}/${targets.length} (${sid}) …`
        );

        const success = await postBlockAction(sid, mode, sessionId, signal, setStatus);

        if (success) {
          ok++;
          failStreak = 0;
          pendingDelta[sid] = mode;
          dirtyWrites++;
          if (dirtyWrites >= STATE_FLUSH_INTERVAL) {
            mergeAndSaveState(pendingDelta);
            for (const key of Object.keys(pendingDelta)) delete pendingDelta[key];
            dirtyWrites = 0;
          }
        } else {
          err++;
          failStreak++;
        }

        recentOutcomes.push(success);
        if (recentOutcomes.length > BREAKER_WINDOW_SIZE) {
          recentOutcomes.shift();
        }

        setProgress(i + 1, targets.length);
        updateStats();

        // Circuit-breaker check: consecutive failures
        if (failStreak >= BREAKER_FAIL_STREAK) {
          setStatus(
            `Circuit-breaker tripped (${failStreak} consecutive failures). Progress saved.`
          );
          return;
        }

        // Circuit-breaker check: sliding-window error rate
        if (recentOutcomes.length >= BREAKER_WINDOW_SIZE) {
          const windowFailures = recentOutcomes.filter((x) => !x).length;
          const errRate = windowFailures / recentOutcomes.length;
          if (errRate > BREAKER_ERROR_RATE) {
            setStatus(
              `Circuit-breaker tripped (${Math.round(errRate * 100)}% error rate). Progress saved.`
            );
            return;
          }
        }

        // Configured delay + 0–25% jitter to reduce rate-limit risk
        if (i + 1 < targets.length) {
          const jitter = Math.random() * delayMs * 0.25;
          await sleepAbortable(delayMs + jitter, signal);
        }
      }

      setStatus(`Done! ${ok} succeeded, ${err} failed.`);
    } catch (e) {
      if (e.name === "AbortError") {
        setStatus(`Stopped by user (progress saved: ${ok} OK).`);
      } else if (e instanceof AuthExpiredError) {
        setStatus(e.message);
      } else {
        console.error("[SGB] Error:", e);
        setStatus(`Error: ${e.message || e}`);
      }
    } finally {
      if (dirtyWrites > 0) mergeAndSaveState(pendingDelta);
      activeController = null;
      setRunning(false);
    }
  });
})();
