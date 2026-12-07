"""Issue #78 reproduction: fullName "San Francisco" gets split as
First "San" / Last "Francisco" by the AI agent, because the sidecar task
prompt passes the raw profile JSON with no name guidance and no
authoritative first/last fields.

Run with: py -3 -m unittest tests.test_name_fields_prompt -v
"""

import io
import json
import sys
import unittest
from unittest import mock

sys.path.insert(0, "sidecar")

import browser_use_agent  # noqa: E402


def run_build_task_with(req):
    instream = io.StringIO(json.dumps(req) + "\n")
    outstream = io.StringIO()
    with mock.patch.object(sys, "stdin", instream), mock.patch.object(sys, "stdout", outstream):
        try:
            browser_use_agent.main()
        except SystemExit:
            pass
    return outstream.getvalue()


REQ = {
    "url": "https://jobs.lever.co/city/1",
    "profile": {"fullName": "San Francisco", "email": "sf@example.com"},
    "llm": {"baseUrl": "https://x/v1", "apiKey": "sk-test", "model": "m"},
}


class TestNameGuidanceInPrompt(unittest.TestCase):
    def test_task_prompt_never_splits_a_two_word_full_name_itself(self):
        """The prompt must not present firstName/lastName facts that were
        derived by whitespace-splitting fullName ("San Francisco" -> "San" /
        "Francisco" is wrong)."""
        task = browser_use_agent.build_task(
            REQ["url"], REQ["profile"], None
        )
        self.assertNotIn("San\n", task)
        self.assertNotIn('"firstName": "San"', task)
        self.assertNotIn('"lastName": "Francisco"', task)

    def test_task_prompt_instructs_how_to_fill_first_last_fields(self):
        """The prompt must carry an explicit rule for First/Last name fields."""
        task = browser_use_agent.build_task(REQ["url"], REQ["profile"], None)
        # rule text present and references the actual field phrasings
        self.assertRegex(task.lower(), r"first name")
        self.assertRegex(task.lower(), r"last name")
        self.assertRegex(task.lower(), r"full ?name")


if __name__ == "__main__":
    unittest.main()
