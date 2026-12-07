// ==UserScript==
// @name         Steam Group Members Blocker
// @namespace    https://github.com/HaveYouTriedDuckTape/Steam-Group-Members-Blocker
// @version      1.2.0
// @description  User-friendly tool to block or unblock members of any public Steam group directly in your browser (Whitelist, Pause/Resume, Adaptive Rate-Limiting, Circuit-Breaker, and Multi-Tab-safe Resume Cache).
// @author       HaveYouTriedDuckTape
// @license      MIT
// @icon         https://steamcommunity.com/favicon.ico
// @homepageURL  https://github.com/HaveYouTriedDuckTape/Steam-Group-Members-Blocker
// @supportURL   https://github.com/HaveYouTriedDuckTape/Steam-Group-Members-Blocker/issues
// @updateURL    https://raw.githubusercontent.com/HaveYouTriedDuckTape/Steam-Group-Members-Blocker/main/steam-group-blocker.user.js
// @downloadURL  https://raw.githubusercontent.com/HaveYouTriedDuckTape/Steam-Group-Members-Blocker/main/steam-group-blocker.user.js
// @match        https://steamcommunity.com/groups/*
// @match        https://steamcommunity.com/gid/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// @run-at       document-idle
// ==/UserScript==

(function () {
  "use strict";

  // Do not run inside embedded iframes or inject the panel twice
  if (window.top !== window.self) return;
  if (document.getElementById("sgb-panel-host")) return;

  // ===========================================================================
  // Configuration & Constants
  // ===========================================================================

  const STORAGE_KEYS = {
    // Keep STATE and WHITELIST on v1 so existing users keep their data on update
    STATE: "sgb_processed_state_v1",
    WHITELIST: "sgb_whitelist_v1",
    // Bump SETTINGS to v2 so upgraded users automatically receive the +30% faster default
    SETTINGS: "sgb_settings_v2",
  };

  const ALLOWED_HOSTS = new Set(["steamcommunity.com", "www.steamcommunity.com"]);
  const RETRYABLE_HTTP = new Set([429, 500, 502, 503, 504]);

  // Speed settings (~30% faster than v1.1.0 defaults: 750ms -> 525ms, 350ms -> 245ms)
  const SPEED_PRESETS = {
    normal: { label: "Normal (Recommended)", delayMs: 525 },
    fast: { label: "Fast (Higher rate-limit risk)", delayMs: 350 },
    slow: { label: "Careful (Safest for huge groups)", delayMs: 900 },
  };

  const REQUEST_TIMEOUT_MS = 20_000;
  const MAX_RETRIES = 3;
  const BASE_BACKOFF_MS = 1_000;
  const PAGE_FETCH_DELAY_MS = 245;
  const MIN_DELAY_MS = 175;
  const DEFAULT_DELAY_MS = SPEED_PRESETS.normal.delayMs;
  const MAX_ADAPTIVE_DELAY_MS = 2_500;
  const JITTER_RATIO = 0.15;
  const STATE_FLUSH_INTERVAL = 20;

  // Circuit-breaker thresholds
  const BREAKER_FAIL_STREAK = 10;
  const BREAKER_WINDOW_SIZE = 10;
  const BREAKER_ERROR_RATE = 0.5;

  // Ensure we are on an expected HTTPS Steam Community origin
  const CURRENT_HOST = window.location.hostname.toLowerCase();
  if (window.location.protocol !== "https:" || !ALLOWED_HOSTS.has(CURRENT_HOST)) {
    return;
  }
  const ORIGIN = window.location.origin;

  /**
   * Extracts the canonical Steam group URL from the current page path.
   * Works on group root pages and sub-pages (e.g. /groups/<slug>/members).
   */
  function getCanonicalGroupInfo() {
    const parts = window.location.pathname.split("/").filter(Boolean);
    if (parts.length < 2) return null;
    const type = parts[0].toLowerCase();
    const slug = parts[1];
    if (type !== "groups" && type !== "gid") return null;
    if (type === "gid" && !/^\d+$/.test(slug)) return null;
    return {
      url: `${ORIGIN}/${type}/${slug}`,
      slug,
    };
  }

  const GROUP_INFO = getCanonicalGroupInfo();
  if (!GROUP_INFO) return;
  const GROUP_URL = GROUP_INFO.url;

  /** Reads a human-friendly group display name from the Steam page DOM. */
  function getGroupDisplayName() {
    const el =
      document.querySelector(".grouppage_header_name") ||
      document.querySelector(".group_header_name") ||
      document.querySelector("h1");
    const raw = (el?.textContent || "").replace(/\s+/g, " ").trim();
    return raw || GROUP_INFO.slug;
  }

  // ===========================================================================
  // Custom Error Types
  // ===========================================================================

  class AuthExpiredError extends Error {
    constructor(msg) {
      super(msg);
      this.name = "AuthExpiredError";
    }
  }

  class SteamXmlError extends Error {
    constructor(msg) {
      super(msg);
      this.name = "SteamXmlError";
    }
  }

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
    if (match && match[1]) {
      try {
        return decodeURIComponent(match[1]);
      } catch {
        return match[1];
      }
    }
    try {
      const pw = getPageWindow();
      if (pw && pw.g_sessionID) return String(pw.g_sessionID);
    } catch {
      // Ignore sandbox access errors
    }
    return null;
  }

  /**
   * Reads the logged-in user's SteamID64 from Steam's page globals, with a
   * read-only inline script fallback for strict sandboxed userscript managers.
   * Steam sets `g_steamID = false` when logged out.
   */
  function getOwnSteamId() {
    try {
      const pw = getPageWindow();
      const sid = pw ? pw.g_steamID : null;
      if (sid && /^\d{16,20}$/.test(String(sid))) return String(sid);
    } catch {
      // Fallback below
    }

    // Fallback: inspect inline scripts for `g_steamID = "7656..."`
    try {
      for (const script of document.scripts) {
        if (script.src || !script.textContent) continue;
        const m = script.textContent.match(/\bg_steamID\s*=\s*["'](\d{16,20})["']/);
        if (m && m[1]) return m[1];
      }
    } catch {
      // Ignore DOM access errors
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

  let storageQuotaWarned = false;

  /**
   * Merges a delta of newly processed IDs into the latest persisted state map.
   * Prevents parallel tabs from overwriting each other's progress.
   * Returns the updated total number of cached entries.
   */
  function mergeAndSaveState(deltaMap) {
    const entries = Object.entries(deltaMap);
    const latest = loadStateMap();
    if (entries.length === 0) return Object.keys(latest).length;

    for (const [sid, action] of entries) {
      latest[sid] = action;
    }
    try {
      GM_setValue(STORAGE_KEYS.STATE, JSON.stringify(latest));
    } catch (err) {
      if (!storageQuotaWarned) {
        storageQuotaWarned = true;
        console.error("[SGB] Failed to persist resume state (storage full?):", err);
      }
    }
    return Object.keys(latest).length;
  }

  function clearStateMap() {
    try {
      GM_setValue(STORAGE_KEYS.STATE, "{}");
      storageQuotaWarned = false;
    } catch (err) {
      console.error("[SGB] Failed to clear resume state:", err);
    }
  }

  function loadSettings() {
    const defaults = {
      mode: "block",
      speedPreset: "normal",
      delayMs: DEFAULT_DELAY_MS,
      resume: true,
      dryRun: false, // Disabled by default for immediate usability
      collapsed: false,
    };
    try {
      const raw = GM_getValue(STORAGE_KEYS.SETTINGS, "{}");
      const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
      const preset =
        parsed?.speedPreset && Object.hasOwn(SPEED_PRESETS, parsed.speedPreset)
          ? parsed.speedPreset
          : "normal";
      const parsedDelay = parseInt(parsed?.delayMs, 10);
      return {
        mode: parsed?.mode === "unblock" ? "unblock" : "block",
        speedPreset: parsed?.speedPreset === "custom" ? "custom" : preset,
        delayMs:
          Number.isFinite(parsedDelay) && parsedDelay >= MIN_DELAY_MS
            ? parsedDelay
            : SPEED_PRESETS[preset].delayMs,
        resume: typeof parsed?.resume === "boolean" ? parsed.resume : true,
        dryRun: false, // Always default to live mode on page load (user can toggle preview anytime)
        collapsed: Boolean(parsed?.collapsed),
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

  /**
   * Parses whitespace/comma/semicolon-separated SteamID64 entries.
   * Returns both valid IDs and count of ignored invalid tokens for user feedback.
   */
  function parseWhitelistDetailed(rawText) {
    const ids = new Set();
    let invalidCount = 0;
    for (const token of String(rawText || "").split(/[\s,;]+/)) {
      const cleaned = token.trim();
      if (!cleaned) continue;
      if (/^\d{16,20}$/.test(cleaned)) {
        ids.add(cleaned);
      } else {
        invalidCount++;
      }
    }
    return { ids, invalidCount };
  }

  // ===========================================================================
  // Timing, Formatting, Retry-After & Response Parsers
  // ===========================================================================

  function makeAbortError() {
    return new DOMException("Aborted", "AbortError");
  }

  /** Formats milliseconds into a friendly ETA string (e.g. "~1m 20s left"). */
  function formatEta(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return "";
    const totalSec = Math.max(1, Math.round(ms / 1000));
    if (totalSec < 60) return `~${totalSec}s left`;
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    if (mins < 60) return `~${mins}m ${secs}s left`;
    const hours = Math.floor(mins / 60);
    const remMins = mins % 60;
    return `~${hours}h ${remMins}m left`;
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
   * Throws `SteamXmlError` for explicit Steam `<error>` nodes (permanent) and
   * standard `Error` for malformed XML/HTML pages (retryable).
   */
  function parseMembersXml(xmlText, fallbackPage) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlText, "application/xml");

    if (doc.querySelector("parsererror")) {
      throw new Error(
        `Invalid XML on page ${fallbackPage} (possible temporary rate-limit or Steam error page).`
      );
    }

    const errNode = doc.querySelector("error");
    if (errNode && errNode.textContent?.trim()) {
      throw new SteamXmlError(`Steam error: ${errNode.textContent.trim()}`);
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

  /**
   * Interprets Steam's BlockUserAjax JSON payload.
   * Supports both bare JSON primitives (e.g. `true`, `false`, `1`, `21`, `84`)
   * and wrapper objects (`{ success: ..., message: ... }`).
   */
  function parseAjaxOutcome(data) {
    const isObj = data !== null && typeof data === "object";
    const s = isObj ? data.success : data;

    if (
      s === true ||
      s === 1 ||
      s === "1" ||
      (typeof s === "string" && s.trim().toLowerCase() === "true")
    ) {
      return { status: "ok", reason: null };
    }

    if (s === 21 || s === "21") {
      return { status: "auth_expired", reason: "EResult 21 (NotLoggedOn)" };
    }

    if (s === 84 || s === "84") {
      return { status: "rate_limit", reason: "EResult 84 (RateLimitExceeded)" };
    }

    const detail = isObj ? data.message || data.error || "" : "";
    const cleanDetail = detail ? ` (${String(detail).slice(0, 80)})` : "";
    return {
      status: "fail",
      reason: `Steam rejected request (response: ${String(s)}${cleanDetail})`,
    };
  }

  // ===========================================================================
  // Steam API Calls (Same-Origin fetch)
  // ===========================================================================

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
          throw new Error(`Could not load page ${page} (network or timeout error).`);
        }
        const waitMs = computeBackoffMs(attempt, null);
        onStatus(`Connection hiccup (page ${page}) – retrying in ${(waitMs / 1000).toFixed(1)}s…`);
        await sleepAbortable(waitMs, userSignal);
        continue;
      } finally {
        req.cleanup();
      }

      // Ensure redirects stayed on steamcommunity.com
      if (resp.url) {
        let finalHost = "";
        try {
          finalHost = new URL(resp.url).hostname.toLowerCase();
        } catch {
          finalHost = "";
        }
        if (finalHost && !ALLOWED_HOSTS.has(finalHost)) {
          throw new Error(`Unexpected redirect to external host: ${finalHost}`);
        }
      }

      if (resp.ok) {
        const text = await resp.text();
        try {
          return parseMembersXml(text, page);
        } catch (parseErr) {
          if (parseErr instanceof SteamXmlError || attempt > MAX_RETRIES) {
            throw parseErr;
          }
          const waitMs = computeBackoffMs(attempt, null);
          onStatus(`Steam returned an error page – retrying in ${(waitMs / 1000).toFixed(1)}s…`);
          await sleepAbortable(waitMs, userSignal);
          continue;
        }
      }

      if (!RETRYABLE_HTTP.has(resp.status) || attempt > MAX_RETRIES) {
        throw new Error(`Steam returned HTTP ${resp.status} while loading member list.`);
      }

      const waitMs = computeBackoffMs(attempt, resp.headers.get("Retry-After"));
      onStatus(`Steam is busy (HTTP ${resp.status}) – waiting ${(waitMs / 1000).toFixed(1)}s…`);
      await sleepAbortable(waitMs, userSignal);
    }

    throw new Error(`Failed to load page ${page} after ${MAX_RETRIES + 1} attempts.`);
  }

  /**
   * Sends a BlockUserAjax POST request for a single SteamID64.
   * Returns `{ ok: boolean, reason: string | null }`.
   * Calls `onRateLimit()` whenever Steam signals HTTP 429 or EResult 84.
   */
  async function postBlockAction(
    steamid,
    mode,
    fallbackSessionId,
    userSignal,
    onStatus,
    onRateLimit
  ) {
    const url = `${ORIGIN}/actions/BlockUserAjax`;

    for (let attempt = 1; attempt <= MAX_RETRIES + 1; attempt++) {
      if (userSignal.aborted) throw makeAbortError();

      // Re-read sessionid cookie before each request in case Steam rotates it mid-run
      const activeSessionId = getSessionId() || fallbackSessionId;
      if (!activeSessionId) {
        throw new AuthExpiredError(
          "Your Steam session ended. Please refresh the page and sign in again."
        );
      }

      const body = new URLSearchParams({
        sessionID: activeSessionId,
        steamid: String(steamid),
        block: mode === "block" ? "1" : "0",
        ajax: "1",
        json: "1",
      });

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
        const reason = err?.name === "TimeoutError" ? "Request timed out" : "Network error";
        if (attempt > MAX_RETRIES) {
          console.warn(`[SGB] sid=${steamid} failed: ${reason}`, err);
          return { ok: false, reason };
        }
        const waitMs = computeBackoffMs(attempt, null);
        onStatus(`${reason} – retrying in ${(waitMs / 1000).toFixed(1)}s…`);
        await sleepAbortable(waitMs, userSignal);
        continue;
      } finally {
        req.cleanup();
      }

      // With redirect: "manual", a login redirect yields type === "opaqueredirect"
      if (resp.type === "opaqueredirect" || (resp.status >= 300 && resp.status < 400)) {
        throw new AuthExpiredError(
          "Your Steam session expired. Please refresh the page and sign in again."
        );
      }

      if (resp.status === 401) {
        throw new AuthExpiredError(
          "Steam session unauthorized (HTTP 401). Please refresh and sign in again."
        );
      }

      if (resp.ok) {
        let data;
        try {
          data = await resp.json();
        } catch {
          const reason = `Unexpected response from Steam (HTTP ${resp.status})`;
          console.warn(`[SGB] sid=${steamid} failed: ${reason}`);
          return { ok: false, reason };
        }

        const outcome = parseAjaxOutcome(data);
        if (outcome.status === "ok") {
          return { ok: true, reason: null };
        }
        if (outcome.status === "auth_expired") {
          throw new AuthExpiredError(
            "You were signed out of Steam (EResult 21). Please refresh and sign in again."
          );
        }
        if (outcome.status === "rate_limit" && attempt <= MAX_RETRIES) {
          onRateLimit();
          const waitMs = computeBackoffMs(attempt, resp.headers.get("Retry-After"));
          onStatus(
            `Steam asked us to slow down – cooling off for ${(waitMs / 1000).toFixed(1)}s…`
          );
          await sleepAbortable(waitMs, userSignal);
          continue;
        }

        console.warn(`[SGB] sid=${steamid} failed: ${outcome.reason}`);
        return { ok: false, reason: outcome.reason };
      }

      if (resp.status === 429) {
        onRateLimit();
      }

      if (!RETRYABLE_HTTP.has(resp.status) || attempt > MAX_RETRIES) {
        const reason = `HTTP ${resp.status}`;
        console.warn(`[SGB] sid=${steamid} failed: ${reason}`);
        return { ok: false, reason };
      }

      const waitMs = computeBackoffMs(attempt, resp.headers.get("Retry-After"));
      onStatus(
        `Steam is busy (HTTP ${resp.status}) – cooling off for ${(waitMs / 1000).toFixed(1)}s…`
      );
      await sleepAbortable(waitMs, userSignal);
    }

    return { ok: false, reason: "Max retries exceeded" };
  }

  // ===========================================================================
  // Shadow-DOM UI (Clean, CSS-Isolated, Beginner-Friendly)
  // ===========================================================================

  function createPanel(initialSettings, initialCacheCount, groupName, isLoggedIn) {
    const host = document.createElement("div");
    host.id = "sgb-panel-host";
    Object.assign(host.style, {
      position: "fixed",
      right: "18px",
      bottom: "18px",
      zIndex: "2147483647",
      fontFamily: "system-ui, -apple-system, Segoe UI, Roboto, Arial, sans-serif",
    });

    const shadow = host.attachShadow({ mode: "open" });

    const style = document.createElement("style");
    style.textContent = `
      *, *::before, *::after { box-sizing: border-box; }
      .card {
        width: 348px;
        background: #1b2838;
        color: #dbe6f0;
        border: 1px solid #3c5b78;
        border-radius: 10px;
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55);
        font-size: 13px;
        line-height: 1.4;
        overflow: hidden;
      }
      .header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 10px 12px;
        background: #171a21;
        border-bottom: 1px solid #2a3f55;
        cursor: pointer;
        user-select: none;
      }
      .header-left {
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: 2px;
      }
      .title {
        font-weight: 700;
        font-size: 13px;
        color: #66c0f4;
        letter-spacing: 0.2px;
      }
      .subtitle {
        font-size: 11px;
        color: #8f98a0;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .header-right {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-shrink: 0;
      }
      .pill {
        font-size: 10px;
        font-weight: 700;
        padding: 2px 7px;
        border-radius: 999px;
        text-transform: uppercase;
        letter-spacing: 0.3px;
      }
      .pill-ok { background: rgba(92, 126, 16, 0.28); color: #a4d007; border: 1px solid rgba(164, 208, 7, 0.4); }
      .pill-warn { background: rgba(184, 59, 59, 0.28); color: #ff8a8a; border: 1px solid rgba(255, 138, 138, 0.4); }
      .toggle-btn {
        width: 22px;
        height: 22px;
        display: grid;
        place-items: center;
        border-radius: 5px;
        background: #243547;
        color: #c7d5e0;
        font-weight: 700;
        font-size: 14px;
      }
      .body {
        padding: 12px;
        display: flex;
        flex-direction: column;
        gap: 10px;
      }
      .body.hidden { display: none; }

      /* Mode segmented switch */
      .mode-switch {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 6px;
        background: #141e2a;
        padding: 4px;
        border-radius: 7px;
        border: 1px solid #2a3f55;
      }
      .mode-btn {
        border: none;
        border-radius: 5px;
        padding: 7px 8px;
        font-size: 12px;
        font-weight: 700;
        cursor: pointer;
        background: transparent;
        color: #8f98a0;
        transition: background 0.15s, color 0.15s;
      }
      .mode-btn:hover:not(:disabled) { color: #ffffff; }
      .mode-btn.active-block { background: #8f2d2d; color: #ffffff; }
      .mode-btn.active-unblock { background: #2d6a8f; color: #ffffff; }
      .mode-btn:disabled { cursor: not-allowed; opacity: 0.6; }

      /* Primary & control buttons */
      .btn-row { display: flex; gap: 6px; }
      .btn {
        border: none;
        border-radius: 6px;
        padding: 9px 12px;
        font-size: 13px;
        font-weight: 700;
        cursor: pointer;
        color: #ffffff;
        transition: filter 0.15s, opacity 0.15s;
      }
      .btn:hover:not(:disabled) { filter: brightness(1.1); }
      .btn:disabled { opacity: 0.45; cursor: not-allowed; }
      .btn-block { background: linear-gradient(180deg, #b83b3b 0%, #8e2828 100%); flex: 1; }
      .btn-unblock { background: linear-gradient(180deg, #3282b8 0%, #245f88 100%); flex: 1; }
      .btn-preview { background: linear-gradient(180deg, #5c7e10 0%, #46610c 100%); flex: 1; }
      .btn-pause { background: #b87a14; flex: 1; }
      .btn-stop { background: #8b2c2c; flex: 1; }
      .btn-secondary {
        background: #2a475e;
        color: #dbe6f0;
        font-size: 12px;
        padding: 7px 10px;
        width: 100%;
      }
      .hidden { display: none !important; }

      /* Progress & stats box */
      .status-card {
        background: #141e2a;
        border: 1px solid #2a3f55;
        border-radius: 7px;
        padding: 9px 10px;
        display: flex;
        flex-direction: column;
        gap: 7px;
      }
      .progress-meta {
        display: flex;
        justify-content: space-between;
        font-size: 11px;
        color: #9cb2c5;
        font-weight: 600;
      }
      .bar-outer {
        width: 100%;
        height: 8px;
        background: #0e1620;
        border-radius: 999px;
        overflow: hidden;
      }
      .bar-inner {
        width: 0%;
        height: 100%;
        background: linear-gradient(90deg, #4fa3d9, #66c0f4);
        transition: width 0.18s ease;
      }
      .stats-grid {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: 6px;
        text-align: center;
      }
      .stat-box {
        background: #1b2838;
        border-radius: 5px;
        padding: 4px 4px;
      }
      .stat-val { font-size: 13px; font-weight: 700; color: #ffffff; }
      .stat-lbl { font-size: 10px; color: #8f98a0; text-transform: uppercase; }
      .stat-ok { color: #a4d007; }
      .stat-err { color: #ff7b7b; }
      .status-msg {
        font-size: 12px;
        color: #c7d5e0;
        min-height: 18px;
        word-break: break-word;
      }
      .status-msg.error { color: #ff8a8a; }
      .status-msg.success { color: #a4d007; }
      .hint-banner {
        font-size: 11px;
        color: #8f98a0;
        text-align: center;
      }

      /* Collapsible options drawer */
      details.options {
        background: #162230;
        border: 1px solid #2a3f55;
        border-radius: 7px;
        padding: 7px 9px;
      }
      details.options summary {
        cursor: pointer;
        user-select: none;
        font-size: 12px;
        font-weight: 600;
        color: #66c0f4;
        list-style: none;
        display: flex;
        justify-content: space-between;
        align-items: center;
      }
      details.options summary::-webkit-details-marker { display: none; }
      details.options summary::after { content: "▸"; font-size: 12px; }
      details.options[open] summary::after { content: "▾"; }
      .options-body {
        margin-top: 9px;
        padding-top: 9px;
        border-top: 1px solid #26394d;
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .field-row {
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 8px;
        font-size: 12px;
      }
      .field-row select,
      .field-row input[type="number"] {
        width: 145px;
        background: #24394d;
        color: #ffffff;
        border: 1px solid #3f5d7a;
        border-radius: 4px;
        padding: 4px 6px;
        font-size: 12px;
      }
      .check-row {
        display: flex;
        align-items: center;
        gap: 8px;
        font-size: 12px;
        cursor: pointer;
      }
      .check-row input[type="checkbox"] {
        accent-color: #66c0f4;
        width: 15px;
        height: 15px;
        margin: 0;
        cursor: pointer;
      }
      .wl-block {
        display: flex;
        flex-direction: column;
        gap: 4px;
      }
      .wl-label { font-size: 12px; font-weight: 600; color: #c7d5e0; }
      .wl-area {
        width: 100%;
        background: #24394d;
        color: #ffffff;
        border: 1px solid #3f5d7a;
        border-radius: 4px;
        padding: 6px;
        font-size: 11px;
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
        resize: vertical;
      }
      .wl-meta { font-size: 11px; color: #8f98a0; }
      .wl-meta.warn { color: #f5b942; }
    `;

    const card = document.createElement("div");
    card.className = "card";

    // --- Header ---
    const header = document.createElement("div");
    header.className = "header";
    header.title = "Click to minimize or expand";

    const headerLeft = document.createElement("div");
    headerLeft.className = "header-left";
    const titleEl = document.createElement("div");
    titleEl.className = "title";
    titleEl.textContent = "Steam Group Blocker";
    const subtitleEl = document.createElement("div");
    subtitleEl.className = "subtitle";
    subtitleEl.textContent = `Group: ${groupName}`;
    subtitleEl.title = GROUP_URL;
    headerLeft.append(titleEl, subtitleEl);

    const headerRight = document.createElement("div");
    headerRight.className = "header-right";
    const authPill = document.createElement("span");
    authPill.className = isLoggedIn ? "pill pill-ok" : "pill pill-warn";
    authPill.textContent = isLoggedIn ? "Signed In" : "Sign In";
    authPill.title = isLoggedIn
      ? "Logged into Steam – ready to run"
      : "Please sign into Steam in this browser first";
    const toggleBtn = document.createElement("span");
    toggleBtn.className = "toggle-btn";
    toggleBtn.textContent = initialSettings.collapsed ? "+" : "−";
    headerRight.append(authPill, toggleBtn);
    header.append(headerLeft, headerRight);

    // --- Body ---
    const body = document.createElement("div");
    body.className = initialSettings.collapsed ? "body hidden" : "body";

    // Mode segmented switch (Block / Unblock)
    const modeSwitch = document.createElement("div");
    modeSwitch.className = "mode-switch";
    const blockModeBtn = document.createElement("button");
    blockModeBtn.type = "button";
    blockModeBtn.className = "mode-btn";
    blockModeBtn.textContent = "Block Members";
    const unblockModeBtn = document.createElement("button");
    unblockModeBtn.type = "button";
    unblockModeBtn.className = "mode-btn";
    unblockModeBtn.textContent = "Unblock Members";
    modeSwitch.append(blockModeBtn, unblockModeBtn);

    // Main Start button & Active Run controls (Pause / Stop)
    const startRow = document.createElement("div");
    startRow.className = "btn-row";
    const startBtn = document.createElement("button");
    startBtn.type = "button";
    startBtn.className = "btn btn-block";
    startRow.appendChild(startBtn);

    const runControlsRow = document.createElement("div");
    runControlsRow.className = "btn-row hidden";
    const pauseBtn = document.createElement("button");
    pauseBtn.type = "button";
    pauseBtn.className = "btn btn-pause";
    pauseBtn.textContent = "Pause";
    const stopBtn = document.createElement("button");
    stopBtn.type = "button";
    stopBtn.className = "btn btn-stop";
    stopBtn.textContent = "Stop";
    runControlsRow.append(pauseBtn, stopBtn);

    // Status & Progress Card
    const statusCard = document.createElement("div");
    statusCard.className = "status-card";

    const progressMeta = document.createElement("div");
    progressMeta.className = "progress-meta";
    const pctText = document.createElement("span");
    pctText.textContent = "0%";
    const etaText = document.createElement("span");
    etaText.textContent = "";
    progressMeta.append(pctText, etaText);

    const barOuter = document.createElement("div");
    barOuter.className = "bar-outer";
    const barInner = document.createElement("div");
    barInner.className = "bar-inner";
    barOuter.appendChild(barInner);

    const statsGrid = document.createElement("div");
    statsGrid.className = "stats-grid";

    function makeStatBox(label, valueClass = "") {
      const box = document.createElement("div");
      box.className = "stat-box";
      const val = document.createElement("div");
      val.className = valueClass ? `stat-val ${valueClass}` : "stat-val";
      val.textContent = "0";
      const lbl = document.createElement("div");
      lbl.className = "stat-lbl";
      lbl.textContent = label;
      box.append(val, lbl);
      return { box, val };
    }

    const okStat = makeStatBox("Done", "stat-ok");
    const skipStat = makeStatBox("Skipped");
    const errStat = makeStatBox("Failed", "stat-err");
    statsGrid.append(okStat.box, skipStat.box, errStat.box);

    const statusMsg = document.createElement("div");
    statusMsg.className = "status-msg";
    statusMsg.textContent = isLoggedIn
      ? "Ready. Click the button above to begin."
      : "Please sign into Steam before starting.";

    statusCard.append(progressMeta, barOuter, statsGrid, statusMsg);

    const tabHint = document.createElement("div");
    tabHint.className = "hint-banner hidden";
    tabHint.textContent = "Tip: Keep this tab visible so your browser doesn't slow it down.";

    // --- Collapsible Options & Whitelist ---
    const optionsDetails = document.createElement("details");
    optionsDetails.className = "options";
    const optionsSummary = document.createElement("summary");
    optionsSummary.textContent = "Options & Whitelist";

    const optionsBody = document.createElement("div");
    optionsBody.className = "options-body";

    // Speed preset dropdown
    const speedRow = document.createElement("label");
    speedRow.className = "field-row";
    const speedLbl = document.createElement("span");
    speedLbl.textContent = "Speed:";
    const speedSelect = document.createElement("select");
    for (const [key, cfg] of Object.entries(SPEED_PRESETS)) {
      const opt = document.createElement("option");
      opt.value = key;
      opt.textContent = cfg.label;
      speedSelect.appendChild(opt);
    }
    const customOpt = document.createElement("option");
    customOpt.value = "custom";
    customOpt.textContent = "Custom (ms)";
    speedSelect.appendChild(customOpt);
    speedSelect.value = initialSettings.speedPreset;
    speedRow.append(speedLbl, speedSelect);

    // Custom delay input (visible when "Custom" is selected)
    const customDelayRow = document.createElement("label");
    customDelayRow.className =
      initialSettings.speedPreset === "custom" ? "field-row" : "field-row hidden";
    const customDelayLbl = document.createElement("span");
    customDelayLbl.textContent = "Custom delay (ms):";
    const delayInput = document.createElement("input");
    delayInput.type = "number";
    delayInput.min = String(MIN_DELAY_MS);
    delayInput.step = "50";
    delayInput.value = String(initialSettings.delayMs);
    customDelayRow.append(customDelayLbl, delayInput);

    // Max targets per run
    const maxRow = document.createElement("label");
    maxRow.className = "field-row";
    const maxLbl = document.createElement("span");
    maxLbl.textContent = "Limit per run (0 = all):";
    const maxInput = document.createElement("input");
    maxInput.type = "number";
    maxInput.min = "0";
    maxInput.value = "0";
    maxInput.title = "Set a number to process a small batch, or 0 for everyone";
    maxRow.append(maxLbl, maxInput);

    // Resume checkbox
    const resumeRow = document.createElement("label");
    resumeRow.className = "check-row";
    const resumeCheck = document.createElement("input");
    resumeCheck.type = "checkbox";
    resumeCheck.checked = initialSettings.resume;
    const resumeSpan = document.createElement("span");
    resumeSpan.textContent = "Skip already processed accounts (Resume)";
    resumeRow.append(resumeCheck, resumeSpan);

    // Dry-Run checkbox (OFF by default as requested)
    const dryRunRow = document.createElement("label");
    dryRunRow.className = "check-row";
    const dryRunCheck = document.createElement("input");
    dryRunCheck.type = "checkbox";
    dryRunCheck.checked = false;
    const dryRunSpan = document.createElement("span");
    dryRunSpan.textContent = "Preview only (Dry-Run – no changes made)";
    dryRunRow.append(dryRunCheck, dryRunSpan);

    // Whitelist block
    const wlBlock = document.createElement("div");
    wlBlock.className = "wl-block";
    const wlLabel = document.createElement("div");
    wlLabel.className = "wl-label";
    wlLabel.textContent = "Protected Accounts (Whitelist):";
    const wlArea = document.createElement("textarea");
    wlArea.className = "wl-area";
    wlArea.rows = 3;
    wlArea.placeholder = "Paste friend SteamID64s here (one per line or comma-separated)";
    wlArea.value = String(GM_getValue(STORAGE_KEYS.WHITELIST, ""));
    const wlMeta = document.createElement("div");
    wlMeta.className = "wl-meta";
    wlBlock.append(wlLabel, wlArea, wlMeta);

    // Clear cache button
    const resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "btn btn-secondary";
    resetBtn.textContent = `Clear Saved Progress (${initialCacheCount})`;

    optionsBody.append(
      speedRow,
      customDelayRow,
      maxRow,
      resumeRow,
      dryRunRow,
      wlBlock,
      resetBtn
    );
    optionsDetails.append(optionsSummary, optionsBody);

    body.append(modeSwitch, startRow, runControlsRow, statusCard, tabHint, optionsDetails);
    card.append(header, body);
    shadow.append(style, card);
    document.body.appendChild(host);

    return {
      header,
      body,
      toggleBtn,
      authPill,
      blockModeBtn,
      unblockModeBtn,
      startRow,
      startBtn,
      runControlsRow,
      pauseBtn,
      stopBtn,
      pctText,
      etaText,
      barInner,
      okVal: okStat.val,
      skipVal: skipStat.val,
      errVal: errStat.val,
      statusMsg,
      tabHint,
      speedSelect,
      customDelayRow,
      delayInput,
      maxInput,
      resumeCheck,
      dryRunCheck,
      wlArea,
      wlMeta,
      resetBtn,
    };
  }

  // ===========================================================================
  // Main Controller
  // ===========================================================================

  const initialSettings = loadSettings();
  const groupDisplayName = getGroupDisplayName();
  const initialLoggedIn = Boolean(getSessionId() && getOwnSteamId());

  const ui = createPanel(
    initialSettings,
    Object.keys(loadStateMap()).length,
    groupDisplayName,
    initialLoggedIn
  );

  let currentMode = initialSettings.mode;
  let isCollapsed = initialSettings.collapsed;
  let activeController = null;
  let activeFlushFn = null;
  let isLiveRunActive = false;
  let isPaused = false;
  let pauseStartedAt = 0;
  let totalPausedMs = 0;

  function persistCurrentSettings() {
    saveSettings({
      mode: currentMode,
      speedPreset: ui.speedSelect.value,
      delayMs: getSelectedDelayMs(),
      resume: ui.resumeCheck.checked,
      collapsed: isCollapsed,
    });
  }

  function getSelectedDelayMs() {
    const preset = ui.speedSelect.value;
    if (preset !== "custom" && Object.hasOwn(SPEED_PRESETS, preset)) {
      return SPEED_PRESETS[preset].delayMs;
    }
    return Math.max(MIN_DELAY_MS, parseInt(ui.delayInput.value, 10) || DEFAULT_DELAY_MS);
  }

  function refreshModeAndButtonUI() {
    ui.blockModeBtn.className =
      currentMode === "block" ? "mode-btn active-block" : "mode-btn";
    ui.unblockModeBtn.className =
      currentMode === "unblock" ? "mode-btn active-unblock" : "mode-btn";

    if (ui.dryRunCheck.checked) {
      ui.startBtn.className = "btn btn-preview";
      ui.startBtn.textContent =
        currentMode === "block" ? "Preview Block (Dry-Run)" : "Preview Unblock (Dry-Run)";
    } else if (currentMode === "block") {
      ui.startBtn.className = "btn btn-block";
      ui.startBtn.textContent = "Block Group Members";
    } else {
      ui.startBtn.className = "btn btn-unblock";
      ui.startBtn.textContent = "Unblock Group Members";
    }
  }

  function refreshWhitelistFeedback() {
    const { ids, invalidCount } = parseWhitelistDetailed(ui.wlArea.value);
    const baseText = `Your own account + ${ids.size} whitelisted ID(s) protected.`;
    if (invalidCount > 0) {
      ui.wlMeta.className = "wl-meta warn";
      ui.wlMeta.textContent = `${baseText} (${invalidCount} invalid entry ignored – use 17-digit SteamID64)`;
    } else {
      ui.wlMeta.className = "wl-meta";
      ui.wlMeta.textContent = baseText;
    }
  }

  function updateCacheButtonLabel(count) {
    const n = typeof count === "number" ? count : Object.keys(loadStateMap()).length;
    ui.resetBtn.textContent = `Clear Saved Progress (${n})`;
  }

  function setStatus(msg, tone = "") {
    ui.statusMsg.textContent = msg;
    ui.statusMsg.className = tone ? `status-msg ${tone}` : "status-msg";
  }

  function setProgress(done, total, etaLabel = "") {
    const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
    ui.barInner.style.width = `${pct}%`;
    ui.pctText.textContent = total > 0 ? `${pct}% (${done}/${total})` : `${pct}%`;
    ui.etaText.textContent = etaLabel;
  }

  function onPageHide() {
    if (activeFlushFn) activeFlushFn();
  }

  function onBeforeUnload(event) {
    if (activeFlushFn) activeFlushFn();
    if (isLiveRunActive) {
      event.preventDefault();
      event.returnValue = "";
    }
  }

  function setRunning(running, isLive = false) {
    isLiveRunActive = running && isLive;
    isPaused = false;
    pauseStartedAt = 0;
    totalPausedMs = 0;
    ui.pauseBtn.textContent = "Pause";

    if (isLiveRunActive) {
      window.addEventListener("beforeunload", onBeforeUnload);
      window.addEventListener("pagehide", onPageHide);
    } else {
      window.removeEventListener("beforeunload", onBeforeUnload);
      window.removeEventListener("pagehide", onPageHide);
    }

    ui.startRow.classList.toggle("hidden", running);
    ui.runControlsRow.classList.toggle("hidden", !running);
    ui.tabHint.classList.toggle("hidden", !(running && isLive));

    ui.blockModeBtn.disabled = running;
    ui.unblockModeBtn.disabled = running;
    ui.speedSelect.disabled = running;
    ui.delayInput.disabled = running;
    ui.maxInput.disabled = running;
    ui.resumeCheck.disabled = running;
    ui.dryRunCheck.disabled = running;
    ui.wlArea.disabled = running;
    ui.resetBtn.disabled = running;
  }

  /** Pauses execution cleanly while keeping Pause duration out of ETA calculations. */
  async function waitWhilePaused(signal) {
    if (!isPaused) return;
    setStatus("Paused. Click Resume to continue.");
    while (isPaused) {
      await sleepAbortable(150, signal);
    }
  }

  /**
   * Inter-request delay that reacts almost immediately to Pause and Stop,
   * so clicking Pause feels instantaneous.
   */
  async function sleepPausable(ms, signal) {
    let remaining = ms;
    while (remaining > 0) {
      await waitWhilePaused(signal);
      const step = Math.min(150, remaining);
      const t0 = performance.now();
      await sleepAbortable(step, signal);
      remaining -= performance.now() - t0;
    }
  }

  // --- Wire up UI Events ---

  refreshModeAndButtonUI();
  refreshWhitelistFeedback();

  ui.header.addEventListener("click", () => {
    isCollapsed = !isCollapsed;
    ui.body.classList.toggle("hidden", isCollapsed);
    ui.toggleBtn.textContent = isCollapsed ? "+" : "−";
    persistCurrentSettings();
  });

  ui.blockModeBtn.addEventListener("click", () => {
    currentMode = "block";
    refreshModeAndButtonUI();
    persistCurrentSettings();
  });

  ui.unblockModeBtn.addEventListener("click", () => {
    currentMode = "unblock";
    refreshModeAndButtonUI();
    persistCurrentSettings();
  });

  ui.speedSelect.addEventListener("change", () => {
    const val = ui.speedSelect.value;
    ui.customDelayRow.classList.toggle("hidden", val !== "custom");
    if (val !== "custom" && Object.hasOwn(SPEED_PRESETS, val)) {
      ui.delayInput.value = String(SPEED_PRESETS[val].delayMs);
    }
    persistCurrentSettings();
  });

  ui.delayInput.addEventListener("change", () => {
    const safe = Math.max(MIN_DELAY_MS, parseInt(ui.delayInput.value, 10) || DEFAULT_DELAY_MS);
    ui.delayInput.value = String(safe);
    persistCurrentSettings();
  });

  ui.resumeCheck.addEventListener("change", persistCurrentSettings);
  ui.dryRunCheck.addEventListener("change", refreshModeAndButtonUI);

  ui.wlArea.addEventListener("input", refreshWhitelistFeedback);
  ui.wlArea.addEventListener("change", () => {
    GM_setValue(STORAGE_KEYS.WHITELIST, ui.wlArea.value);
    refreshWhitelistFeedback();
  });

  ui.resetBtn.addEventListener("click", () => {
    if (
      window.confirm(
        "Clear all saved progress? Previously processed accounts will be checked again on future runs."
      )
    ) {
      clearStateMap();
      updateCacheButtonLabel(0);
      setStatus("Saved progress cleared.");
    }
  });

  ui.pauseBtn.addEventListener("click", () => {
    if (!activeController) return;
    isPaused = !isPaused;
    ui.pauseBtn.textContent = isPaused ? "Resume" : "Pause";
    if (isPaused) {
      pauseStartedAt = performance.now();
      setStatus("Paused. Click Resume to continue.");
    } else if (pauseStartedAt > 0) {
      totalPausedMs += performance.now() - pauseStartedAt;
      pauseStartedAt = 0;
      setStatus("Resuming…");
    }
  });

  ui.stopBtn.addEventListener("click", () => {
    if (activeController) {
      isPaused = false;
      setStatus("Stopping and saving progress…");
      activeController.abort();
    }
  });

  // --- Main Execution Flow ---

  ui.startBtn.addEventListener("click", async () => {
    const mode = currentMode;
    const dryRun = ui.dryRunCheck.checked;
    const useResume = ui.resumeCheck.checked;
    const maxTargets = Math.max(0, parseInt(ui.maxInput.value, 10) || 0);
    const baseDelayMs = getSelectedDelayMs();

    // Reflect sanitized values in UI and persist preferences
    ui.maxInput.value = String(maxTargets);
    ui.delayInput.value = String(baseDelayMs);
    persistCurrentSettings();
    GM_setValue(STORAGE_KEYS.WHITELIST, ui.wlArea.value);

    const { ids: protectedIds } = parseWhitelistDetailed(ui.wlArea.value);
    const sessionId = getSessionId();
    const ownSteamId = getOwnSteamId();
    if (ownSteamId) protectedIds.add(ownSteamId);

    // Refresh login badge dynamically
    const loggedIn = Boolean(sessionId && ownSteamId);
    ui.authPill.className = loggedIn ? "pill pill-ok" : "pill pill-warn";
    ui.authPill.textContent = loggedIn ? "Signed In" : "Sign In";

    if (!dryRun && !loggedIn) {
      setStatus(
        "You are not signed into Steam. Please log in on steamcommunity.com, refresh this page, and try again.",
        "error"
      );
      return;
    }

    // Friendly safety confirmation before making real changes
    if (!dryRun) {
      const actionVerb = mode === "block" ? "BLOCK" : "UNBLOCK";
      const scopeText =
        maxTargets > 0 ? `up to ${maxTargets} members` : "all remaining members";
      const okToStart = window.confirm(
        `Group: ${groupDisplayName}\n\n` +
          `This will ${actionVerb} ${scopeText} on your Steam account.\n` +
          `Your own account and whitelisted IDs are automatically protected.\n\n` +
          `Continue?`
      );
      if (!okToStart) return;
    }

    activeController = new AbortController();
    const { signal } = activeController;

    const initialStateMap = loadStateMap();
    const pendingDelta = Object.create(null);
    let dirtyWrites = 0;

    function flushPendingDelta() {
      if (dirtyWrites <= 0) return;
      const totalCached = mergeAndSaveState(pendingDelta);
      for (const key of Object.keys(pendingDelta)) delete pendingDelta[key];
      dirtyWrites = 0;
      updateCacheButtonLabel(totalCached);
    }

    activeFlushFn = flushPendingDelta;
    setRunning(true, !dryRun);
    setProgress(0, 0);

    let skippedKnown = 0;
    let skippedProtected = 0;
    let ok = 0;
    let err = 0;
    let failStreak = 0;
    let lastFailureReason = "";
    let effectiveDelayMs = baseDelayMs;
    const recentOutcomes = [];

    const updateStats = () => {
      ui.okVal.textContent = String(ok);
      ui.skipVal.textContent = String(skippedKnown + skippedProtected);
      ui.errVal.textContent = String(err);
    };
    updateStats();

    const handleRateLimitSlowdown = () => {
      const nextDelay = Math.min(MAX_ADAPTIVE_DELAY_MS, Math.round(effectiveDelayMs * 1.25));
      if (nextDelay > effectiveDelayMs) {
        effectiveDelayMs = nextDelay;
        console.info(`[SGB] Adaptive slowdown: delay increased to ${effectiveDelayMs}ms`);
      }
    };

    try {
      // --- Phase 1: Fetch group member list XML pages ---
      const seen = new Set();
      const targets = [];
      let page = 1;
      let totalPages = 1;

      while (true) {
        await waitWhilePaused(signal);
        setStatus(`Loading member list (page ${page} of ${totalPages})…`);
        const res = await fetchMembersPage(page, signal, setStatus);
        totalPages = res.totalPages;

        let newUniqueOnPage = 0;
        for (const sid of res.ids) {
          if (seen.has(sid)) continue;
          seen.add(sid);
          newUniqueOnPage++;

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

        setProgress(page, totalPages, "Reading list…");
        updateStats();

        if (
          !res.hasNext ||
          page >= totalPages ||
          newUniqueOnPage === 0 ||
          (maxTargets > 0 && targets.length >= maxTargets)
        ) {
          break;
        }
        page++;
        await sleepPausable(PAGE_FETCH_DELAY_MS, signal);
      }

      if (targets.length === 0) {
        setProgress(1, 1, "");
        setStatus(
          `Nothing new to process (skipped ${skippedKnown + skippedProtected} protected or already done).`,
          "success"
        );
        return;
      }

      if (dryRun) {
        setProgress(targets.length, targets.length, "Preview");
        setStatus(
          `Preview complete: ${targets.length} account(s) would be ${
            mode === "block" ? "blocked" : "unblocked"
          }. Uncheck "Preview only" to run for real.`,
          "success"
        );
        return;
      }

      // --- Phase 2: Process accounts sequentially with adaptive pacing & circuit-breaker ---
      const actionStartTs = performance.now();
      totalPausedMs = 0;
      setProgress(0, targets.length, "Estimating time…");

      for (let i = 0; i < targets.length; i++) {
        await waitWhilePaused(signal);
        const sid = targets[i];
        const verb = mode === "block" ? "Blocking" : "Unblocking";
        setStatus(`${verb} member ${i + 1} of ${targets.length}…`);

        const result = await postBlockAction(
          sid,
          mode,
          sessionId,
          signal,
          setStatus,
          handleRateLimitSlowdown
        );

        if (result.ok) {
          ok++;
          failStreak = 0;
          pendingDelta[sid] = mode;
          dirtyWrites++;
          if (dirtyWrites >= STATE_FLUSH_INTERVAL) {
            flushPendingDelta();
          }
        } else {
          err++;
          failStreak++;
          if (result.reason) lastFailureReason = result.reason;
        }

        recentOutcomes.push(result.ok);
        if (recentOutcomes.length > BREAKER_WINDOW_SIZE) {
          recentOutcomes.shift();
        }

        const processed = i + 1;
        let etaStr = "";
        if (processed >= 3 && processed < targets.length) {
          const activeElapsed = Math.max(1, performance.now() - actionStartTs - totalPausedMs);
          const avgPerUser = activeElapsed / processed;
          etaStr = formatEta(avgPerUser * (targets.length - processed));
        }

        setProgress(processed, targets.length, etaStr);
        updateStats();

        // Circuit-breaker check: consecutive failures
        if (failStreak >= BREAKER_FAIL_STREAK) {
          const detail = lastFailureReason ? ` (${lastFailureReason})` : "";
          setStatus(
            `Stopped automatically after ${failStreak} failures in a row${detail}. Your progress was saved.`,
            "error"
          );
          return;
        }

        // Circuit-breaker check: sliding-window error rate
        if (recentOutcomes.length >= BREAKER_WINDOW_SIZE) {
          const windowFailures = recentOutcomes.filter((x) => !x).length;
          const errRate = windowFailures / recentOutcomes.length;
          if (errRate > BREAKER_ERROR_RATE) {
            const detail = lastFailureReason ? ` (${lastFailureReason})` : "";
            setStatus(
              `Stopped automatically due to high error rate (${Math.round(
                errRate * 100
              )}%)${detail}. Your progress was saved.`,
              "error"
            );
            return;
          }
        }

        // Adaptive delay + 0–15% jitter to stay fast while reducing rate-limit spikes
        if (i + 1 < targets.length) {
          const jitter = Math.random() * effectiveDelayMs * JITTER_RATIO;
          await sleepPausable(effectiveDelayMs + jitter, signal);
        }
      }

      const suffix = err > 0 && lastFailureReason ? ` (last issue: ${lastFailureReason})` : "";
      setStatus(
        `Finished! ${ok} completed, ${err} failed.${suffix}`,
        err === 0 ? "success" : ""
      );
    } catch (e) {
      if (e.name === "AbortError") {
        setStatus(`Stopped. Progress saved (${ok} completed).`);
      } else if (e instanceof AuthExpiredError) {
        setStatus(e.message, "error");
      } else {
        console.error("[SGB] Error:", e);
        setStatus(`Error: ${e.message || e}`, "error");
      }
    } finally {
      flushPendingDelta();
      activeFlushFn = null;
      activeController = null;
      setRunning(false);
    }
  });
})();
