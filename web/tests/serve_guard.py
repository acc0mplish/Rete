"""Check PRD-448's synthetic-only source boundary without starting a server."""

import re
import unittest
from pathlib import Path


WEB = Path(__file__).resolve().parents[1]
PRIVATE_ORIGIN = WEB / "src" / "private_origin"


class ServeSourceBoundary(unittest.TestCase):
    def test_serve_module_is_test_only(self):
        source = PRIVATE_ORIGIN.with_suffix(".rs").read_text(encoding="utf-8")
        self.assertEqual(
            re.findall(r"(?m)^.*\bmod\s+serve\s*;", source),
            ["mod serve;"],
        )
        self.assertRegex(source, r"(?m)^#\[cfg\(test\)\]\nmod serve;$")

    def test_synthetic_modules_do_not_bind_or_register_routes(self):
        for name in ("serve.rs", "serve_gate.rs"):
            with self.subTest(name=name):
                source = (PRIVATE_ORIGIN / name).read_text(encoding="utf-8")
                self.assertNotRegex(
                    source,
                    r"\b(?:TcpListener|UdpSocket|Router|from_fn_with_state)\b"
                    r"|\.\s*(?:bind|route|layer)\s*\(",
                )


if __name__ == "__main__":
    unittest.main()
