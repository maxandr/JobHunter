<div align="center">

# MyJobsDesk

**A local job-search assistant that runs on your own Claude Code or Codex account.**<br>
It finds jobs, scores them against your resume, writes a tailored CV and cover letter, and fills in the form.<br>
You still press Submit.

![License: MIT](https://img.shields.io/badge/license-MIT-blue)
![Windows | macOS | Linux](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-0078d4)
![No dependencies](https://img.shields.io/badge/dependencies-none-lightgrey)
[![Donate](https://img.shields.io/badge/donate-Stripe-635bff)](https://buy.stripe.com/28E3cxdwfg239VQ9RBbfO01)

<a href="docs/promo.mp4"><img src="docs/promo.gif" alt="Still job hunting with a doc full of pluses? MyJobsDesk finds jobs, scores each one against your resume, writes a CV per job with nothing invented, and keeps every application in one place" width="900"></a>

<sub>Made-up candidate and companies. <a href="docs/promo.mp4">Full-quality video</a></sub>

</div>

- **Free.** No subscription or API key: AI runs use your Claude Code or Codex plan.
- **Private.** Everything stays in a folder on your computer.
- **Honest.** The code checks every CV for numbers and skills that aren't in your resume.

## What it does

| | |
|---|---|
| 🔎 **Finds jobs** | Web search, LinkedIn public pages, Greenhouse / Lever / Ashby / Workable boards, a daily index of ~10,000 company boards, any site or Telegram channel. Duplicates and closed listings are dropped. |
| 🎯 **Scores fit** | 0–100 with a breakdown, plus which requirements your resume covers and which it doesn't. |
| 💰 **Shows pay** | The posted range, or a market estimate with sources. |
| 📝 **Tailors the CV** | ATS keywords, no invented experience, a diff against your base CV, and an ATS score. Cover letter included. |
| 🤝 **Finds people** | A recruiter and possible referrers at the company, with a ready LinkedIn note. |
| 🖊️ **Fills the form** | In your own browser, with your logins, via the extension. Auto apply only when you ask. |
| 📋 **Tracks it all** | New → Interested → Applied → Interview → Offer. Skip reasons teach future searches. |

<details>
<summary><b>Longer demo:</b> fit breakdown, people to contact, ATS score and the diff against your base CV</summary>

<a href="docs/demo.mp4"><img src="docs/demo.gif" alt="MyJobsDesk demo: job list, fit score, tailored CV, ATS score and changes vs the base CV" width="900"></a>

</details>

## Quick start

You need a Chromium browser and [Claude Code](https://claude.ai/code) (or Codex) logged in. Node.js is not needed: it comes inside the download.

```powershell
irm https://claude.ai/install.ps1 | iex        # Windows (PowerShell)
```
```bash
curl -fsSL https://claude.ai/install.sh | bash  # macOS / Linux
```

Run `claude` once to log in. Prefer Codex? Install it (`npm install -g @openai/codex` needs Node.js), run `codex login`, then pick it on the Setup tab.

1. Download the archive for your system from **[the latest release](https://github.com/maxandr/JobHunter/releases/latest)** and unpack it anywhere:
   Windows `MyJobsDesk-vX.Y.Z-windows-x64.zip`, macOS with Apple Silicon `…-macos-arm64.zip`, macOS with Intel `…-macos-x64.zip`, Linux `…-linux-x64.tar.gz`.
   (With `git clone` instead, you need Node.js 22+.)
2. Start it: **`start.bat`** on Windows, **`start.command`** on macOS, `bash start.sh` on Linux.
   The app opens at `http://localhost:4317`. On macOS the first time: right-click `start.command` → **Open**. After a `git clone`, the first start also installs the better form-filling engine (~8 MB, no browser download); if that fails, use Setup → **Form filling engine** → **Install**.
3. Fill in **Resume & profile**, or import your resume from a PDF.
4. Press **Find new jobs**. The first search takes 3–15 minutes.

**Extension** (fills forms in your own browser): Setup tab → **Browser extension** → **Install extension**. It opens the extensions page and the folder; turn on **Developer mode**, press **Load unpacked** and paste the copied path. By hand: `chrome://extensions` → **Developer mode** → **Load unpacked** → the `extension` folder.
**Firefox** (128+): open `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…** → `manifest.json` in the `extension` folder. Firefox removes it on every restart, so load it again each time. It fills forms the plain way only: the Playwright engine needs a Chromium browser. Safari is not supported; on a Mac use Chrome, Edge or Brave.

**Update:** unpack the new archive over the old folder (or `git pull`). Your `data/` and `config.json` stay. Coming from 1.2 or older? That folder was called `JobHunter`: copy its `data/` and `config.json` into the new `MyJobsDesk` folder.

## Good to know

- **Costs.** Each action is one `claude -p` / `codex exec` run on your plan. A search uses a noticeable share of your limits, a CV a little. Settings has presets from Economy to Maximum.
- **Your data** is plain files in `data/`: jobs, resume, profile, and a CV and letter per job. Back it up like any folder.
- **Perplexity** is used automatically if your claude.ai account has the connector, or add a key in `mcp-perplexity.json`.
- **LinkedIn** may answer "429" if you search too often; turn it off in Settings → Search.
- **Company boards.** Search also looks through ~10,000 company job boards (Greenhouse, Lever, Ashby) by your "Look for" words. A daily index is downloaded from GitHub (a few MB, kept in `data/`); only the matching postings are opened. Turn it off in Settings → Search. Company list: [LastRound AI ATS Company Directory](https://datahub.io/lastroundai-hiring-data/lastroundai-hiring-data/ats-directory), CC BY 4.0.

<details>
<summary><b>FAQ</b></summary>

**Will it apply without asking me?** No. Only **Try to auto apply** submits, and only the one application you pressed it for.

**Will the CV make up experience?** It shouldn't. Claude may use only your resume and profile, then the code checks the CV for new numbers and skills and fixes them. The ATS tab marks anything new in red. Still, read every CV before sending.

**Where does my resume go?** Only to the AI you picked (Anthropic or OpenAI), through their CLI and your account.

**Can LinkedIn block my account?** Search reads public pages without logging in. Form filling uses your logins, so use auto apply at your own risk.

**Forms with custom dropdowns, iframes or several steps?** They need the optional Playwright engine (`playwright-core`, drives the browser you already have). The release archives include it. After a `git clone` it installs itself on the first start (Node.js 20+ and npm), or from Setup → **Form filling engine**. Without it the built-in filler is used, just not on those forms. Set `"applyEngine": "cdp"` in `config.json` to force the built-in one.

**macOS or Linux?** Yes. It's mostly tested on Windows, so please open an issue if something breaks.

</details>

<details>
<summary><b>For developers</b></summary>

- `server.js` web server, `public/` the page, `extension/` the form filler, `lib/` the rest.
- `lib/ai.js` hides the agents behind `runAgent({ prompt, schema, tools, config })` → `{ data, costUsd, durationMs }`. Adapters: `lib/claude.js`, `lib/codex.js`.
- `npm test` runs the tests; `node test/settings-browser.js` checks Settings in a real browser, `node test/apply-pw-smoke.js` the Playwright form filler.
- `search.js` runs one search without the UI; `schedule-daily-search.bat` / `.sh` runs it daily.

</details>

## Security & disclaimer

The server listens only on `127.0.0.1` and rejects requests from other sites. The extension can access all sites because forms can be anywhere, but acts only when you press a button in the app. See [SECURITY.md](SECURITY.md).

Use at your own risk. Not affiliated with LinkedIn, Anthropic, OpenAI or any job site. Automated reading and form filling may go against some sites' terms. Check every CV, letter and form before it goes out.

## Support & license

MyJobsDesk is free. If it helped, you can [support it with a donation](https://buy.stripe.com/28E3cxdwfg239VQ9RBbfO01).

[MIT](LICENSE). Geist fonts under the SIL OFL. ATS scoring ported from [Resume Matcher](https://github.com/srbhr/Resume-Matcher) (Apache-2.0, see [THIRD_PARTY_LICENSES](THIRD_PARTY_LICENSES)).
