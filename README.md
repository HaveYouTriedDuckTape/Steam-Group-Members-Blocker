# Steam Group Members Blocker

[![Install with Tampermonkey](https://img.shields.io/badge/Install-Tampermonkey%20%2F%20Violentmonkey-brightgreen?style=for-the-badge)](https://github.com/HaveYouTriedDuckTape/Steam-Group-Members-Blocker/raw/refs/heads/main/steam-group-blocker.user.js)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue?style=for-the-badge)](LICENSE)

A browser userscript that lets you **block or unblock** members of public Steam groups directly on Steam Community pages through a lightweight floating control panel.

---

## Step-by-Step Guide (For Beginners)

You do not need any coding or command-line skills to use this script. Follow these steps in order:

### 1. Install a Userscript Manager
Install a free browser extension that runs userscripts:
* **Tampermonkey** (recommended for Chrome, Edge, Firefox, Brave, Opera)
* **Violentmonkey** (open-source alternative)

### 2. Install the Userscript
1. Click the **Install with Tampermonkey / Violentmonkey** badge at the top of this page (or open `steam-group-blocker.user.js` and click **Raw**).
2. Your userscript manager will open an installation screen.
3. Click **Install**.

### 3. Log In to Steam in Your Browser
1. Open [steamcommunity.com](https://steamcommunity.com) and sign in to your Steam account.
2. Keep your session active in the browser before starting any live run.

### 4. Open a Steam Group Page
Visit any public Steam group page, such as:
* `https://steamcommunity.com/groups/example-group`
* `https://steamcommunity.com/gid/103582791429521412`

After the page loads, the **Steam Group Blocker** box appears in the **bottom-right corner**.

### 5. Test First with Dry-Run (Recommended)
1. Keep **Dry-Run (preview only)** checked (enabled by default).
2. Select **Block** or **Unblock**.
3. Click **Start**.
4. The script reads the group's member XML list and shows how many accounts **would** be targeted without changing anything on your account.

### 6. Run Live Actions Safely
1. Once you have checked the preview, **uncheck** **Dry-Run (preview only)**.
2. Set **Max targets** if you want to process a limited batch first (or leave at `0` for all remaining new members).
3. Click **Start** and confirm the dialog.
4. Leave the tab open in a visible browser window until it finishes. You can use **Pause**, **Stop**, or **Clear Resume Cache** at any time.

---

## Key Features

* **No Manual Cookie Extraction:** Runs directly on `steamcommunity.com` using your browser session.
* **Dry-Run Preview:** Check target counts before making live changes.
* **Self-Protection & Whitelist:** Automatically skips your own SteamID64 and any SteamID64s saved in the whitelist.
* **Pause, Stop & Resume Cache:** Stop or pause at any time without losing completed entries; already processed accounts can be skipped on future runs.
* **Rate-Limit & Circuit-Breaker Guardrails:** Configurable delay with jitter, `Retry-After` / rate-limit handling, session expiration checks, and automatic stop on repeated errors.

---

## Good to Know & Troubleshooting

* **Keep the browser window open:** Browsers throttle background or minimized tabs, which can slow down long runs.
* **Use reasonable delays:** Very short delays can trigger Steam rate limits; `750 ms` or higher is a safer starting point for large groups.
* **"Not logged into Steam" message:** Sign in at `steamcommunity.com` and refresh the group page.
* **Private or restricted member lists:** Group member XML feeds require a publicly accessible member list on Steam.

---

## Disclaimer

Use this script responsibly and at your own risk. Mass-blocking or unblocking accounts may be subject to Steam rate limits and platform rules. This project is not affiliated with or endorsed by Valve Corporation.

---

## License

Released under the [MIT License](LICENSE).
