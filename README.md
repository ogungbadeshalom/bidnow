# BidNow

BidNow watches job links you paste, opens each application in a headed
browser, fills the form from your saved profile, uploads your resume, and
submits — with you watching the whole time.

## Install (Windows)

Download `BidNow-Setup-1.0.0.exe` and run it. Windows SmartScreen will show
a warning on first run ("Windows protected your PC") because the installer
is not code-signed — click **More info → Run anyway** to proceed. The app
installs per-user and no administrator rights are required.

## Building the installer

```
npm install
npm run dist
```

The NSIS installer is written to `dist/BidNow-Setup-1.0.0.exe`.

## Setup

1. Install dependencies and run tests:

   ```
   npm install
   npm test
   npm run lint
   ```

2. (Optional) AI agent mode uses the
   [browser-use](https://github.com/browser-use/browser-use) Python library.
   It requires **Python 3.11+** on the machine (tested with 3.13 on Windows):

   ```
   py -3.13 -m venv .venv
   .venv\Scripts\pip install "browser-use==1.0.9" playwright
   .venv\Scripts\python -m playwright install chromium
   ```

   BidNow finds the sidecar Python via the `BIDNOW_SIDECAR_PYTHON` env var
   (set it to `.venv\Scripts\python.exe`), falling back to `python` on PATH.

## Running

```
npm start
```

Paste one job link per line and click **Apply Now**. Two modes:

- **Deterministic (default)** — hand-written ATS detection and field mapping
  (Greenhouse / Lever / Ashby), runs fully on device.
- **AI agent (browser-use)** — a Python browser-use agent reads the page and
  fills the form with your profile. It **stops before the final submit**;
  you review the filled form and click Submit yourself. Each agent action is
  logged to run.log.

## AI / LLM settings

Configure in Profile Data → AI: base URL (default
`https://freeinference.org/v1`), model (default `deepseek-v4-flash`) and API
key. The key stays on device (local profile JSON, main process only) and is
used for custom-question answers and, in AI mode, the browser-use agent.

## Privacy

Profile data leaves the device only via LLM calls you configure. Resume and
profile fields are sent to the target job page and to the LLM endpoint you
set — nothing else, no telemetry.
