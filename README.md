# Steam Group Members Blocker

[![Install with Tampermonkey](https://img.shields.io/badge/Install-Tampermonkey%20%2F%20Violentmonkey-brightgreen?style=for-the-badge)](https://raw.githubusercontent.com/HaveYouTriedDuckTape/steam-group-blocker-userscript/main/steam-group-blocker.user.js)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue?style=for-the-badge)](LICENSE)

A browser userscript that lets you **block or unblock** members of public Steam groups directly on Steam Community pages using a built-in control panel.

---

## Step-by-Step Guide (For Beginners)

No programming or command-line experience is required. Follow these steps carefully:

### Step 1: Install a Userscript Manager
Install one of these free browser extensions (available for Chrome, Edge, Firefox, Brave, and Opera):
* **Tampermonkey** (recommended)
* **Violentmonkey** (open-source alternative)

### Step 2: Install the Script
1. Open `steam-group-blocker.user.js` in this repository.
2. Click the **Raw** button (top right of the file view) — or click the **Install** badge at the top of this README.
3. Your userscript manager will open an installation tab showing the script details. Click **Install**.

### Step 3: Log Into Steam in Your Browser
1. Go to [steamcommunity.com](https://steamcommunity.com) and **log in** to your Steam account.
2. Make sure you are logged in before running any live blocking or unblocking actions.

### Step 4: Open a Steam Group Page
Navigate to any public Steam group page, for example:
* `https://steamcommunity.com/groups/your-group-name`
* `https://steamcommunity.com/gid/123456789`

Once the page finishes loading, the **Steam Group Blocker** panel appears in the **bottom-right corner**.

### Step 5: Test First with Dry-Run (Recommended)
1. Leave **Dry-Run (preview only)** **checked** (it is turned on by default for safety).
2. Choose **Mode** (**Block** or **Unblock**).
3. Click **Start**.
4. The script fetches the member list and shows how many accounts **would** be processed — without changing anything on your Steam account.

### Step 6: Run for Real
1. Once you are happy with the Dry-Run preview, **uncheck** **Dry-Run (preview only)**.
2. Optionally set **Max targets** (for example `50` to test a small batch first, or `0` to process all new members).
3. Click **Start** and confirm the safety prompt.
4. Keep the browser tab open and visible while it runs. You can **Pause**, **Stop**, or **Clear Resume Cache** at any time.

---

## Features

* **No Cookie Copying Required:** Runs directly on `steamcommunity.com` using your active browser session.
* **Dry-Run Mode:** Preview target counts before making any changes.
* **Automatic Self-Protection & Whitelist:** Automatically skips your own SteamID64 and any SteamID64s you add to the whitelist (saved automatically).
* **Pause, Stop & Multi-Tab-Safe Resume:** Pause or stop anytime without losing progress; already processed IDs are skipped on future runs.
* **Rate-Limit & Circuit-Breaker Protection:** Adds configurable delays with random jitter, honors `Retry-After` / Steam rate limits (`EResult 84`), detects expired sessions, and stops automatically if errors spike.

---

## Important Tips & Troubleshooting

* **Keep the tab active:** Browsers throttle timers in background or minimized tabs. Keep the Steam window open while processing large groups.
* **Avoid overly aggressive delays:** Very short delays (e.g., `250 ms`) can trigger Steam rate limits. `750 ms` or higher is recommended for large groups.
* **"Not logged into Steam" error:** Log in at `steamcommunity.com` and refresh the group page.
* **Private or restricted groups:** Steam's XML member list (`/memberslistxml/?xml=1`) only works for groups whose member list is publicly accessible.

---

## Disclaimer

Use this tool responsibly and at your own risk. Mass-blocking or unblocking accounts may be subject to Steam rate limits or platform terms. This project is not affiliated with or endorsed by Valve Corporation.

---

## License

This project is licensed under the **MIT License** — see the [LICENSE](LICENSE) file for details.
