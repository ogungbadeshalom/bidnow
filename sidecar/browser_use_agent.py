"""BidNow AI-agent sidecar: browser-use driven form filling.

Contract (with src/main/agent-sidecar.js):
  stdin : one JSON object
          { url, profile, resumePath?, llm?: { baseUrl, apiKey, model } }
  stdout: one JSON object (the LAST one on stdout is the result)
          { ok: true,  filled: [{label, value}], notes }
          { ok: false, error }
  stderr: free-form progress lines (forwarded to run.log)

Behavior (VISION.md):
  - headed browser only (headless=False)
  - fills the application form from the profile, uploads the resume when a
    file input exists, then STOPS before the final submit — the user always
    clicks Submit themselves in AI mode
  - no CAPTCHA solving, no bot-detection evasion (captcha_solver disabled)
  - profile data reaches only the configured LLM and the target page
"""

import json
import sys
from typing import Any

RESULT = {"ok": False, "error": "sidecar did not produce a result"}


def emit_progress(line: str) -> None:
    print(line, file=sys.stderr, flush=True)


def emit_result(result: dict[str, Any]) -> None:
    print(json.dumps(result), flush=True)


def build_task(url: str, profile: dict[str, Any], resume_path: str | None) -> str:
    """Minimal task prompt: profile fields + goal, no page dumps."""
    profile_json = json.dumps({k: v for k, v in profile.items() if k not in ("llm", "resumePath") and v})
    lines = [
        f"Go to {url} and find the job application form (it may be behind an "
        "'Apply' button or inside an iframe).",
        "Fill in the application form fields using ONLY this profile data:",
        profile_json,
    ]
    if resume_path:
        lines.append(
            f"If the form has a resume/CV file upload, upload the file at: {resume_path}"
        )
    lines += [
        "Answer any required custom questions briefly and truthfully using only "
        "the profile data; if a question cannot be answered from the profile, "
        "leave it empty.",
        "Do NOT create accounts, do NOT click any final submit / 'Submit "
        "application' button. STOP as soon as the form is filled (or you "
        "determine it cannot be filled) and report which fields you filled.",
    ]
    return "\n".join(lines)


def main() -> int:
    try:
        req = json.loads(sys.stdin.readline())
    except Exception as err:
        emit_result({"ok": False, "error": f"invalid request JSON: {err}"})
        return 1

    url = req.get("url") or ""
    profile = req.get("profile") or {}
    resume_path = req.get("resumePath")
    llm = req.get("llm") or {}
    if not url:
        emit_result({"ok": False, "error": "missing url"})
        return 1
    if not llm.get("apiKey"):
        emit_result({"ok": False, "error": "no LLM API key configured (Profile Data > AI)"})
        return 1

    try:
        # imports are lazy so a bad request still produces a clean JSON error
        from browser_use import Agent, Browser, ChatOpenAI

        chat_llm = ChatOpenAI(
            llm.get("model") or "deepseek-v4-flash",
            base_url=llm.get("baseUrl") or "https://freeinference.org/v1",
            api_key=llm.get("apiKey"),
        )
        # headed always (VISION.md); no captcha solver is used (local
        # Chromium has none) — no CAPTCHA solving, no bot-detection evasion
        browser = Browser("chromium", headless=False)
        agent = Agent(
            build_task(url, profile, resume_path),
            llm=chat_llm,
            browser=browser,
        )
        emit_progress("[sidecar] agent starting")
        try:
            history = agent.run_sync()
        except Exception as err:
            # hard failures (no browser, missing key) surface as a failed
            # sidecar run — never as a fake success with an empty fill
            emit_result({"ok": False, "error": f"{type(err).__name__}: {err}"})
            return 1
        finally:
            try:
                import asyncio

                asyncio.run(browser.stop())
            except Exception:
                pass
        # the loop reports LLM auth/network/model failures through
        # history.status == 'error' (with .error set), not by raising
        status = getattr(history, "status", "completed")
        error = getattr(history, "error", None)
        if status != "completed" or error:
            emit_result(
                {
                    "ok": False,
                    "error": f"agent run failed (status {status}): {error or 'unknown error'}",
                }
            )
            return 1
        filled = []
        notes = ""
        if history is not None:
            try:
                final = history.final_result()
                if final:
                    notes = str(final)[:500]
            except Exception:
                pass
        emit_progress("[sidecar] agent finished (stopped before submit)")
        emit_result({"ok": True, "filled": filled, "notes": notes or "form fill finished; review before submitting"})
        return 0
    except Exception as err:
        emit_result({"ok": False, "error": f"{type(err).__name__}: {err}"})
        return 1


if __name__ == "__main__":
    sys.exit(main())
