# Steam Group Members Blocker

[![Install Script](https://img.shields.io/badge/Install-Tampermonkey%20%2F%20Violentmonkey-brightgreen?style=for-the-badge)](https://raw.githubusercontent.com/HaveYouTriedDuckTape/Steam-Group-Members-Blocker/main/steam-group-blocker.user.js)
[![Version](https://img.shields.io/badge/Version-1.2.0-66c0f4?style=for-the-badge)](https://raw.githubusercontent.com/HaveYouTriedDuckTape/Steam-Group-Members-Blocker/main/steam-group-blocker.user.js)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue?style=for-the-badge)](LICENSE)

A lightweight, beginner-friendly browser userscript that lets you **block or unblock** members of any public Steam group directly on Steam Community pages — no terminal, no Python setup, and no manual cookie copying required.

---

## Quick Start Guide

Follow these five steps to get started in under two minutes:

### Step 1: Install a Userscript Manager
Add one of these free browser extensions (works on Chrome, Firefox, Edge, Brave, and Opera):
* **Tampermonkey** *(recommended)* — available in your browser's official extension store
* **Violentmonkey** *(open-source alternative)* — available for Chrome, Firefox, and Edge

### Step 2: Install This Script (1-Click)
1. Click the green **Install** button at the top of this page (or open [`steam-group-blocker.user.js`](steam-group-blocker.user.js) and click **Raw**).
2. Your browser extension will open an installation screen showing the script details.
3. Click **Install**.

*(Future updates can be installed automatically through Tampermonkey/Violentmonkey.)*

### Step 3: Sign In to Steam in Your Browser
1. Go to [steamcommunity.com](https://steamcommunity.com) and sign in to your Steam account.
2. The script uses your active browser login automatically — you **never** need to copy passwords or cookies.

### Step 4: Open Any Public Steam Group
Visit the Steam group whose members you want to block or unblock, for example:
* `https://steamcommunity.com/groups/example-group`
* `https://steamcommunity.com/gid/103582791429521412`

Once the page loads, the **Steam Group Blocker** panel appears in the **bottom-right corner** showing the group name and a green **Signed In** badge.

### Step 5: Block or Unblock Members
1. Choose **Block Members** or **Unblock Members** at the top of the panel.
2. *(Optional)* Click **Options & Whitelist** if you want to add friends to the whitelist, set a limit per run, or run a **Preview only (Dry-Run)** first.
3. Click **Block Group Members** (or **Unblock Group Members**) and confirm the safety pop-up.
4. Watch the live progress bar and estimated remaining time (**ETA**). You can click **Pause** or **Stop** at any time without losing your progress.

---

## Understanding the Control Panel

### Main Controls
| Element | What it does |
| :--- | :--- |
| **Signed In / Sign In badge** | Shows whether you are logged in to Steam in the current browser. |
| **Block / Unblock switch** | Selects whether to block or unblock members of the open group. |
| **Start / Pause / Stop** | Starts the run, pauses/resumes immediately, or stops and saves your progress. |
| **Done / Skipped / Failed** | Live counters for processed, protected/already-done, and failed accounts. |

### Options & Whitelist (Optional Drawer)
* **Speed:**
  * **Normal (Recommended)** — balanced speed (~525 ms delay + small random jitter) for reliable runs.
  * **Fast** — quicker (~350 ms), slightly higher chance of triggering Steam rate limits.
  * **Careful** — slower (~900 ms), ideal for very large groups (10,000+ members).
  * **Custom (ms)** — set your own delay (minimum `175 ms`).
* **Limit per run (`0 = all`):** Process only a set number of accounts at once (e.g., `50` or `200`), or leave at `0` for the entire group.
* **Skip already processed accounts (Resume):** Enabled by default. Remembers completed accounts so you can stop and continue later — or process overlapping groups without repeating work.
* **Preview only (Dry-Run):** Disabled by default. Turn this on if you only want to count how many accounts *would* be affected without making any changes.
* **Protected Accounts (Whitelist):** Paste 17-digit **SteamID64** values (one per line or separated by commas) to make sure specific friends are never touched. Your own Steam account is **always** protected automatically.
* **Clear Saved Progress:** Resets the stored resume cache if you want to re-check previously processed accounts.

---

## Built-In Safety & Reliability Features

* **Automatic Self-Protection:** Detects your own SteamID64 and never attempts to block your own account.
* **Adaptive Rate-Limiting:** If Steam responds with a rate limit (`HTTP 429` or `EResult 84`), the script cools off and automatically slows down its pacing for the rest of the run.
* **Circuit-Breaker:** Automatically stops and saves progress if 10 requests fail in a row or the error rate exceeds 50%, preventing endless failed attempts.
* **Session Expiry Detection:** Stops immediately with a clear message if your Steam login expires (`HTTP 401`, login redirect, or `EResult 21`).
* **Multi-Tab-Safe Storage & Tab Protection:** Merges progress safely across tabs, flushes pending changes if you close the page, and warns before closing an active live run.
* **Isolated UI (Shadow DOM):** Clean, dark Steam-styled panel that will not break or clash with Steam's page layout.

---

## Tips & Troubleshooting

* **Keep the browser tab visible during large runs:** Modern browsers heavily throttle timers in background or minimized tabs. For groups with thousands of members, keep the Steam tab open in its own visible window.
* **How do I find a friend's SteamID64 for the Whitelist?**
  Open their Steam profile URL. If it looks like `steamcommunity.com/profiles/76561198...`, that 17-digit number is their SteamID64. If they use a custom URL (`/id/...`), add `?xml=1` to the end of their profile URL and copy the number inside `<steamID64>`.
* **The panel shows a red "Sign In" badge:**
  Sign in at [steamcommunity.com](https://steamcommunity.com) and refresh the group page.
* **"Steam error" or no members loaded:**
  The script reads Steam's public group XML list (`/memberslistxml/?xml=1`). Private or restricted groups whose member list is hidden cannot be fetched.
* **Stopped automatically due to errors / rate limits:**
  Wait a few minutes, switch **Speed** to **Careful**, and click Start again. Because **Resume** is enabled by default, it will pick up right where it left off.

---

## Privacy & Security

* Runs **100% locally** in your browser.
* Only communicates with `steamcommunity.com` (never sends data to external servers).
* Your whitelist, settings, and resume cache stay inside your browser's userscript storage (`GM_getValue` / `GM_setValue`).

---

## Disclaimer

Use this tool responsibly and at your own risk. Mass-blocking or unblocking accounts is subject to Steam's rate limits and platform terms. This project is an independent open-source tool and is not affiliated with or endorsed by Valve Corporation.

---

## License

This project is licensed under the [MIT License](LICENSE).

---

#### Does anyone have a coffee for me 🥹? 
<Details>
  <summary><b>Support</b></summary>

  If you like this project, you can support me by buying me a coffee. Thanks! 🫶

  [![Ko-fi](https://img.shields.io/badge/support_me_on_ko--fi-F16061?style=for-the-badge&logo=kofi&logoColor=f5f5f5)](https://ko-fi.com/haveyoutriedducktape)

</Details>
