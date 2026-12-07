# Steam Group Members Blocker

[![Install Userscript](https://img.shields.io/badge/Install-Tampermonkey%20%2F%20Violentmonkey-brightgreen?style=for-the-badge)](https://raw.githubusercontent.com/HaveYouTriedDuckTape/Steam-Group-Members-Blocker/main/steam-group-blocker.user.js)
[![Version](https://img.shields.io/badge/Version-1.1.0-66c0f4?style=for-the-badge)](https://github.com/HaveYouTriedDuckTape/Steam-Group-Members-Blocker/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue?style=for-the-badge)](LICENSE)

A lightweight browser userscript that lets you **block or unblock** members of any public Steam group directly on Steam Community pages — no terminal, no Python, and no manual cookie copying required.

---

## Step-by-Step Tutorial (No Script Experience Needed)

You do **not** need any programming or command-line knowledge to use this tool. Just follow these six simple steps:

### Step 1: Install a Userscript Manager
A userscript manager is a free browser extension that safely runs small add-on scripts on websites you choose.

Install **one** of these extensions for your browser (Chrome, Edge, Firefox, Brave, or Opera):
* **[Tampermonkey](https://www.tampermonkey.net/)** *(recommended for most users)*
* **[Violentmonkey](https://violentmonkey.github.io/)** *(free & open-source alternative)*

> **Note for Chrome / Edge / Brave users:** After installing Tampermonkey, make sure **"Allow User Scripts"** (or **Developer Mode**) is enabled in your browser's extension settings if Tampermonkey prompts you to do so.

### Step 2: Install This Script (1-Click)
1. Click the green **Install** button at the top of this page (or open [`steam-group-blocker.user.js`](steam-group-blocker.user.js) and click **Raw**).
2. A new tab from Tampermonkey or Violentmonkey will open automatically.
3. Click **Install**. That's it!

### Step 3: Sign In to Steam in Your Browser
1. Open [steamcommunity.com](https://steamcommunity.com) in the same browser.
2. Log in to your Steam account as usual.

### Step 4: Open a Public Steam Group Page
Go to any public Steam group page, for example:
* `https://steamcommunity.com/groups/example-group`
* `https://steamcommunity.com/gid/103582791429521412`

Once the page finishes loading, a floating **Steam Group Blocker** box will appear in the **bottom-right corner** of the page. *(You can click its title bar to minimize or expand it anytime.)*

### Step 5: Test First with Dry-Run (Safe Preview)
Before changing anything on your account, run a quick preview:
1. Keep **Dry-Run (preview only)** checked *(it is enabled by default for safety)*.
2. Choose your **Mode**: **Block** or **Unblock**.
3. Click **Start**.
4. The script will load the group's member list and tell you exactly how many accounts **would** be processed — without blocking or unblocking anyone.

### Step 6: Run for Real
1. **Uncheck** **Dry-Run (preview only)**.
2. *(Optional)* Set **Max targets** to a small number like `10` or `50` for your first test, or leave it at `0` to process all remaining new members.
3. Click **Start** and confirm the popup dialog.
4. Keep the browser window open and visible while it runs. You can **Pause** or **Stop** at any time — your progress is saved automatically.

---

## Control Panel Explained

| Option / Button | What it does |
| :--- | :--- |
| **Mode** | Choose whether to **Block** or **Unblock** group members. |
| **Max targets (`0 = all`)** | Limits how many new accounts are processed in one run. Great for testing small batches. |
| **Delay per request (ms)** | Wait time between requests in milliseconds (minimum `250 ms`, default `750 ms`). Higher values reduce the chance of Steam rate limits. |
| **Dry-Run (preview only)** | Safe simulation mode. Counts targets without sending any block/unblock requests. Always starts checked. |
| **Resume (skip processed)** | Skips accounts that were already successfully processed in previous runs. |
| **Whitelist** | Expandable box where you can paste SteamID64s (one per line or comma-separated) that should **never** be blocked or unblocked. |
| **Start / Pause / Stop** | Start a run, pause/resume mid-run, or stop immediately while saving progress. |
| **Clear Resume Cache (`N`)** | Shows how many accounts are currently saved in the local cache and lets you reset it. |

---

## Key Features & Safety Guardrails

* **Automatic Self-Protection:** Automatically detects your own SteamID64 and skips your account.
* **Persistent Whitelist:** Protect friends or specific accounts by adding their 17-digit SteamID64.
* **Multi-Tab-Safe Resume Cache:** Progress is saved locally in your userscript manager and merged safely across tabs, plus flushed automatically if you close or reload the page.
* **Rate-Limit Protection:** Adds random jitter to delays and automatically cools down if Steam returns HTTP `429`, a `Retry-After` header, or `EResult 84`.
* **Circuit-Breaker:** Automatically stops a run if 10 requests fail in a row or if the error rate exceeds 50% over the last 10 requests, displaying the last error reason right in the panel.
* **Session Expiry Detection:** Stops cleanly if your Steam login expires instead of spamming failed requests.

---

## Tips & Troubleshooting (FAQ)

* **Keep the browser window visible:** Modern browsers slow down timers in minimized or background tabs. For large groups, keep the Steam tab open in its own visible window.
* **I get `"Not logged into Steam"`:** Sign in at [steamcommunity.com](https://steamcommunity.com) and refresh the group page.
* **The circuit-breaker tripped:** Steam may be temporarily rate-limiting your account. Wait a few minutes, increase **Delay per request** (e.g., to `1000–1500 ms`), and click **Start** again — with **Resume** enabled, it will continue right where it left off.
* **How do I find someone's SteamID64 for the Whitelist?** Open their Steam profile URL (`steamcommunity.com/profiles/7656119...`) or use a lookup tool like [steamid.io](https://steamid.io/).
* **Why doesn't a group load?** Steam's XML member list (`/memberslistxml/?xml=1`) only works for groups with a publicly accessible member list.

---

## Privacy & Security

* Runs **100% locally** inside your browser on `steamcommunity.com`.
* **No external servers, tracking, or analytics.**
* Never asks for your password or manual cookie exports.

---

## Disclaimer

Use this script responsibly and at your own risk. Mass-blocking or unblocking accounts may be subject to Steam rate limits and platform terms. This project is not affiliated with, endorsed by, or connected to Valve Corporation.

---

## License

Licensed under the [MIT License](LICENSE).
