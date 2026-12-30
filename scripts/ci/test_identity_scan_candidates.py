"""Regression fixtures for identity scan candidate filtering."""
from dataclasses import replace
import json
from unittest.mock import patch

from test_identity_single_source import IdentityCheckerTestCase, checker, identity_json


class RegexSpy:
    def __init__(self, regex, calls):
        self._regex = regex
        self._calls = calls

    def finditer(self, *args, **kwargs):
        self._calls.append(self._regex.pattern)
        return self._regex.finditer(*args, **kwargs)

    def __getattr__(self, name):
        return getattr(self._regex, name)


class IdentityScanCandidateTests(IdentityCheckerTestCase):
    def identity(self, **overrides):
        values, errors = checker.validate_base_identity(json.loads(identity_json(**overrides)))
        self.assertEqual(errors, [])
        return values

    def test_irrelevant_lines_limit_full_regex_enumerations(self):
        identity = self.identity()
        root = self.make_fixture({
            "src/settings.ts": (
                "const unrelated = 7383\n" * 1000
                + 'const bundle = "app.rete.client";\n'
                + 'const protocol = "rete/1";\n'
            ),
        })
        calls = []
        build_literals = checker.build_literal_patterns
        build_frozen = checker.build_frozen_patterns

        def spy_literals(values):
            return tuple(
                replace(item, regex=RegexSpy(item.regex, calls))
                for item in build_literals(values)
            )

        def spy_frozen(allowlist):
            return [
                replace(item, regex=RegexSpy(item.regex, calls))
                for item in build_frozen(allowlist)
            ]

        with (
            patch.object(checker, "build_literal_patterns", spy_literals),
            patch.object(checker, "build_frozen_patterns", spy_frozen),
        ):
            scan = checker.scan_repository(root, identity)

        self.assertEqual(scan.errors, [])
        self.assertEqual(scan.scanned_files, 1)
        self.assertEqual(scan.unexpected_occurrences, 1)
        self.assertEqual(scan.unexpected_samples[0].literal, "bundle_id")
        self.assertEqual(scan.frozen_by_token, {"rete/1": 1})
        self.assertLess(len(calls), 200, "full regex finditer calls")

    def test_custom_identity_preserves_ignorecase_matches(self):
        identity = self.identity(
            product_name="Proj-iSk", service_identifier="Proj-iSk", data_path="directory-isk",
        )
        variants = ("isk", "ISK", "\u0130sk", "\u0131sk", "i\u017fk", "is\u212a")
        fields = (
            ("productName", "product_name", "Proj-iSk"),
            ("serviceIdentifier", "service_identifier", "Proj-iSk"),
            ("dataPath", "data_path", "directory-isk"),
        )
        lines = [
            f'  const {key} = "{expected[:-3]}{variant}";\n'
            for key, _, expected in fields
            for variant in variants
        ]
        root = self.make_fixture({"src/settings.ts": "".join(lines)})
        scan = checker.scan_repository(root, identity, max_samples=len(lines), allowlist=())
        self.assertEqual(scan.errors, [])
        self.assertEqual(scan.unexpected_occurrences, len(lines))
        self.assertEqual(
            [(sample.line, sample.column, sample.literal, sample.text)
             for sample in scan.unexpected_samples],
            [(index * len(variants) + offset + 1, 9, literal, expected)
             for index, (_, literal, expected) in enumerate(fields)
             for offset in range(len(variants))],
        )

    def test_frozen_longest_match_and_literal_precedence(self):
        identity = self.identity(product_name="Isk", data_path="Isk", service_identifier="Isk")
        tokens = ("Isk", "Isk/1")
        allowlist = tuple(
            checker.AllowlistEntry(f"custom-{index}", "frozen-wire", "*", "frozen", token)
            for index, token in enumerate(tokens)
        )
        root = self.make_fixture({
            "src/frozen.ts": '  const productName = "Isk/1";\n  const name = "Isk";\n',
            "src/literal.ts": '  const name = "Isk";\n  const other = "ISK/1";\n',
        })
        scan = checker.scan_repository(root, identity, allowlist=allowlist)
        self.assertEqual(scan.errors, [])
        self.assertEqual(scan.frozen_by_token, {"Isk/1": 1, "Isk": 2})
        self.assertEqual(
            [(sample.path, sample.line, sample.column, sample.text)
             for sample in scan.frozen_samples],
            [("src/frozen.ts", 1, 24, "Isk/1"), ("src/frozen.ts", 2, 17, "Isk"),
             ("src/literal.ts", 1, 17, "Isk")],
        )
        self.assertEqual(scan.unexpected_occurrences, 0)

        scan = checker.scan_repository(root, identity, allowlist=())
        self.assertEqual(scan.errors, [])
        self.assertEqual(scan.frozen_occurrences, 0)
        self.assertEqual(
            [(sample.path, sample.line, sample.column, sample.literal)
             for sample in scan.unexpected_samples],
            [("src/frozen.ts", 1, 9, "product_name"),
             ("src/frozen.ts", 2, 17, "data_path"),
             ("src/literal.ts", 1, 17, "data_path")],
        )
        self.assertEqual(scan.unexpected_occurrences, 3)

    def test_localization_pattern_applies_only_to_resource_paths(self):
        identity = self.identity(product_name="Isk", service_identifier="Isk")
        content = '\n  "new.setup.key": "Use Isk to connect",\n'
        path = "client/src/locales/en.ts"
        root = self.make_fixture({path: content, "src/en.ts": content})
        scan = checker.scan_repository(root, identity, allowlist=())
        self.assertEqual(scan.errors, [])
        self.assertEqual(scan.scanned_files, 2)
        self.assertEqual(scan.unexpected_occurrences, 1)
        sample, = scan.unexpected_samples
        self.assertEqual(
            (sample.path, sample.line, sample.column, sample.literal, sample.text),
            (path, 2, content.splitlines()[1].index("Isk") + 1, "product_name", "Isk"),
        )

    def test_exclusions_preserve_production_offsets_and_sample_limits(self):
        content = (
            '\n'
            '// app.rete.client rete/1\n'
            '/*\n'
            'app.rete.client rete/1\n'
            '*/\n'
            '#[cfg(test)]\n'
            'mod tests {\n'
            '    const PAIR: &str = "app.rete.client rete/1";\n'
            '}\n'
            '  const LIVE: &str = "app.rete.client rete/1";\n'
            '  const NEXT: &str = "app.rete.client rete/1";\n'
        )
        root = self.make_fixture({
            "src/live.rs": content,
            "scripts/ci/test_fixture.py": 'value = "app.rete.client rete/1"\n',
        })
        identity = self.identity()
        for limit in (0, 1):
            with self.subTest(limit=limit):
                scan = checker.scan_repository(root, identity, max_samples=limit)
                self.assertEqual(scan.errors, [])
                self.assertEqual(scan.allowlisted_files, 1)
                self.assertEqual(scan.scanned_files, 1)
                self.assertEqual(scan.unexpected_occurrences, 2)
                self.assertEqual(scan.frozen_occurrences, 2)
                for samples, token in (
                    (scan.unexpected_samples, "app.rete.client"),
                    (scan.frozen_samples, "rete/1"),
                ):
                    live_line = content.splitlines()[9]
                    self.assertEqual(
                        [(sample.path, sample.line, sample.column, sample.text)
                         for sample in samples],
                        [("src/live.rs", 10, live_line.index(token) + 1, token)][:limit],
                    )

    def test_empty_files_and_empty_allowlist(self):
        root = self.make_fixture({"src/empty.ts": "", "src/blank.ts": "\n  \t\n"})
        scan = checker.scan_repository(root, self.identity(), allowlist=(), max_samples=0)
        self.assertEqual(scan.errors, [])
        self.assertEqual(scan.scanned_files, 2)
        self.assertEqual(scan.unexpected_occurrences, 0)
        self.assertEqual(scan.frozen_occurrences, 0)
        self.assertEqual(scan.unexpected_samples, [])
        self.assertEqual(scan.frozen_samples, [])


if __name__ == "__main__":
    import unittest

    unittest.main()
