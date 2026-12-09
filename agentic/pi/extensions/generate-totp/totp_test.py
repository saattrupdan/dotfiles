"""Exercise the local CLI with synthetic QR images and an isolated Keychain double."""

import base64
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import quote

import pyotp
import qrcode
import totp
from click.testing import CliRunner

SECRET = base64.b32encode(b"12345678901234567890").decode()
URI = pyotp.TOTP(SECRET, digits=8).provisioning_uri(
    name="synthetic", issuer_name="Example"
)


class Keychain:
    def __init__(self) -> None:
        self.raw: str | None = None
        self.writes = 0
        self.fail_status = 0

    def check(self, query: dict[str, object]) -> None:
        if (
            query[totp.Security.kSecAttrService],
            query[totp.Security.kSecAttrAccount],
        ) != (totp.SERVICE, totp.ACCOUNT):
            raise AssertionError("Unexpected Keychain location")

    def copy(
        self, query: dict[str, object], _result: object
    ) -> tuple[int, bytes | None]:
        self.check(query)
        return (
            (0, self.raw.encode())
            if self.raw is not None
            else (totp.Security.errSecItemNotFound, None)
        )

    def update(self, query: dict[str, object], attributes: dict[str, bytes]) -> int:
        self.check(query)
        if self.fail_status:
            return self.fail_status
        if self.raw is None:
            return totp.Security.errSecItemNotFound
        self.raw = attributes[totp.Security.kSecValueData].decode()
        self.writes += 1
        return 0

    def add(self, query: dict[str, object], _result: object) -> tuple[int, None]:
        self.check(query)
        if self.fail_status:
            return self.fail_status, None
        if self.raw is not None:
            return totp.Security.errSecDuplicateItem, None
        self.raw = bytes(query[totp.Security.kSecValueData]).decode()
        self.writes += 1
        return 0, None


def varint(value: int) -> bytes:
    result = bytearray()
    while value > 127:
        result.append((value & 127) | 128)
        value >>= 7
    result.append(value)
    return bytes(result)


def numeric(field: int, value: int) -> bytes:
    return varint(field << 3) + varint(value)


def binary(field: int, value: bytes) -> bytes:
    return varint((field << 3) | 2) + varint(len(value)) + value


def migration(index: int, size: int = 2, otp_type: int = 2, version: int = 1) -> str:
    account = (
        binary(1, b"12345678901234567890")
        + binary(2, f"synthetic-{index}".encode())
        + binary(3, b"Example")
        + numeric(4, 1)
        + numeric(5, 2)
        + numeric(6, otp_type)
    )
    payload = (
        binary(1, account)
        + numeric(2, version)
        + numeric(3, size)
        + numeric(4, index)
        + numeric(5, 123)
    )
    return "otpauth-migration://offline?data=" + quote(
        base64.b64encode(payload).decode(), safe=""
    )


class TotpCLI(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.keychain = Keychain()
        self.runner = CliRunner()
        self.patches = [
            patch.object(
                totp.Security, "SecItemCopyMatching", side_effect=self.keychain.copy
            ),
            patch.object(
                totp.Security, "SecItemUpdate", side_effect=self.keychain.update
            ),
            patch.object(totp.Security, "SecItemAdd", side_effect=self.keychain.add),
            patch.object(
                totp.Security,
                "SecItemDelete",
                side_effect=AssertionError("Must never delete"),
            ),
            patch.object(totp.sys, "platform", "darwin"),
            patch.object(totp.Path, "home", return_value=self.root),
        ]
        for item in self.patches:
            item.start()
            self.addCleanup(item.stop)

    def image(self, uri: str, name: str = "qr.png") -> str:
        path = self.root / name
        qrcode.make(uri).save(path)
        return str(path)

    def invoke(self, args: list[str]) -> dict[str, object]:
        result = self.runner.invoke(totp.main, args)
        self.assertEqual(result.exit_code, 0, type(result.exception).__name__)
        self.assertNotIn(SECRET, result.output)
        self.assertNotIn("otpauth", result.output)
        return json.loads(result.output)

    def test_lists_names_without_returning_secrets(self) -> None:
        self.keychain.raw = json.dumps({"work": {"uri": URI}, "email": {"uri": URI}})
        self.assertEqual(
            self.invoke(["--list"]), {"status": "listed", "names": ["email", "work"]}
        )
        self.assertEqual(self.keychain.writes, 0)

    def test_generates_rfc6238_reference_code_from_existing_vault(self) -> None:
        self.keychain.raw = json.dumps({"work": {"uri": URI}})
        with patch.object(totp.time, "time", return_value=59):
            self.assertEqual(
                self.invoke(["work"]),
                {
                    "status": "generated",
                    "name": "work",
                    "code": "94287082",
                    "valid_for": 1,
                },
            )
        self.assertEqual(self.keychain.writes, 0)

    def test_refresh_adds_real_qr_and_preserves_existing_keys(self) -> None:
        self.keychain.raw = json.dumps({"existing": {"uri": URI}})
        with patch.object(totp, "dialog", return_value={"confirmed": True}):
            result = self.invoke(
                ["--refresh-secret", "--screenshot", self.image(URI), "work"]
            )
        self.assertEqual(result, {"status": "saved", "names": ["work"]})
        self.assertEqual(
            json.loads(self.keychain.raw),
            {"existing": {"uri": URI}, "work": {"uri": URI}},
        )
        self.assertEqual(self.keychain.writes, 1)

    def test_replacement_is_explicit_and_keeps_other_accounts(self) -> None:
        self.keychain.raw = json.dumps({"work": {"uri": "old"}, "other": {"uri": URI}})
        prompts: list[str] = []

        def confirm(kind: str, prompt: str) -> dict[str, object]:
            self.assertEqual(kind, "confirm")
            prompts.append(prompt)
            return {"confirmed": True}

        with patch.object(totp, "dialog", side_effect=confirm):
            self.invoke(["--refresh-secret", "--screenshot", self.image(URI), "work"])
        self.assertIn("REPLACE", prompts[0])
        self.assertIn("work", prompts[0])
        self.assertNotIn(SECRET, prompts[0])
        self.assertEqual(
            json.loads(self.keychain.raw), {"work": {"uri": URI}, "other": {"uri": URI}}
        )

    def test_cancelled_or_missing_confirmation_never_writes(self) -> None:
        for answer in [{"cancelled": True}, {}]:
            with (
                self.subTest(answer=answer),
                patch.object(totp, "dialog", return_value=answer),
            ):
                self.assertEqual(
                    self.invoke(
                        ["--refresh-secret", "--screenshot", self.image(URI), "work"]
                    )["status"],
                    "cancelled",
                )
        self.assertEqual(self.keychain.writes, 0)

    def test_embedded_service_and_account_names_need_only_one_confirmation(
        self,
    ) -> None:
        prompts: list[str] = []

        def confirm(kind: str, prompt: str) -> dict[str, object]:
            self.assertEqual(kind, "confirm")
            prompts.append(prompt)
            return {"confirmed": True}

        with patch.object(totp, "dialog", side_effect=confirm):
            self.assertEqual(
                self.invoke(["--refresh-secret", "--screenshot", self.image(URI)]),
                {"status": "saved", "names": ["example-synthetic"]},
            )
        self.assertEqual(len(prompts), 1)
        self.assertIn("Example", prompts[0])
        self.assertIn("synthetic", prompts[0])
        self.assertNotIn(SECRET, prompts[0])
        with patch.object(totp.time, "time", return_value=59):
            self.assertEqual(self.invoke(["example-synthetic"])["code"], "94287082")

    def test_colliding_embedded_names_keep_both_accounts(self) -> None:
        files = [
            self.image(URI),
            self.image(URI.replace("synthetic", "synthetic%21"), "collision.png"),
        ]
        with patch.object(totp, "dialog", return_value={"confirmed": True}):
            self.assertEqual(
                self.invoke(
                    [
                        "--refresh-secret",
                        "--screenshot",
                        files[0],
                        "--screenshot",
                        files[1],
                    ]
                )["names"],
                ["example-synthetic", "example-synthetic-2"],
            )
        self.assertEqual(
            self.invoke(["--list"])["names"],
            ["example-synthetic", "example-synthetic-2"],
        )
        self.assertEqual(len(json.loads(self.keychain.raw)), 2)

    def test_file_picker_and_private_naming_support_multiple_sources(self) -> None:
        files = [
            self.image(URI),
            self.image(URI.replace("synthetic", "second"), "qr2.png"),
        ]
        responses = [
            {"paths": files},
            {"confirmed": True},
        ]
        with patch.object(totp, "dialog", side_effect=responses):
            self.assertEqual(
                self.invoke(["--refresh-secret"]),
                {"status": "saved", "names": ["example-synthetic", "example-second"]},
            )
        self.assertEqual(
            set(json.loads(self.keychain.raw)), {"example-synthetic", "example-second"}
        )

    def test_complete_google_export_is_imported_as_totp(self) -> None:
        files = [self.image(migration(i), f"batch{i}.png") for i in range(2)]
        with patch.object(
            totp,
            "dialog",
            side_effect=[
                {"confirmed": True},
            ],
        ):
            self.assertEqual(
                self.invoke(
                    [
                        "--refresh-secret",
                        "--screenshot",
                        files[0],
                        "--screenshot",
                        files[1],
                    ]
                )["names"],
                ["example-synthetic-0", "example-synthetic-1"],
            )
        with patch.object(totp.time, "time", return_value=59):
            self.assertEqual(self.invoke(["example-synthetic-0"])["code"], "94287082")

    def test_version_two_google_export_imports_all_three_parts(self) -> None:
        files = [
            self.image(migration(i, size=3, version=2), f"v2-{i}.png") for i in range(3)
        ]
        args = ["--refresh-secret"]
        for file in files:
            args.extend(["--screenshot", file])
        with patch.object(
            totp,
            "dialog",
            side_effect=[
                {"confirmed": True},
            ],
        ):
            self.assertEqual(
                self.invoke(args),
                {
                    "status": "saved",
                    "names": [
                        "example-synthetic-0",
                        "example-synthetic-1",
                        "example-synthetic-2",
                    ],
                },
            )
        with patch.object(totp.time, "time", return_value=59):
            for name in [
                "example-synthetic-0",
                "example-synthetic-1",
                "example-synthetic-2",
            ]:
                self.assertEqual(self.invoke([name])["code"], "94287082")

    def test_unrecognised_google_versions_never_write(self) -> None:
        for version in [0, 3]:
            with (
                self.subTest(version=version),
                patch.object(
                    totp, "dialog", side_effect=AssertionError("Must not prompt")
                ),
            ):
                result = self.runner.invoke(
                    totp.main,
                    [
                        "--refresh-secret",
                        "--screenshot",
                        self.image(migration(0, size=1, version=version)),
                        "work",
                    ],
                )
                self.assertNotEqual(result.exit_code, 0)
        self.assertEqual(self.keychain.writes, 0)

    def test_invalid_or_incomplete_qrs_never_write(self) -> None:
        cases = [
            "not-a-totp",
            migration(0),
            migration(0, size=1, otp_type=1),
            "otpauth://totp/bad?secret=INVALID!",
        ]
        for index, uri in enumerate(cases):
            with (
                self.subTest(index=index),
                patch.object(
                    totp, "dialog", side_effect=AssertionError("Must not prompt")
                ),
            ):
                result = self.runner.invoke(
                    totp.main,
                    [
                        "--refresh-secret",
                        "--screenshot",
                        self.image(uri, f"bad{index}.png"),
                        "work",
                    ],
                )
                self.assertNotEqual(result.exit_code, 0)
        self.assertEqual(self.keychain.writes, 0)

    def test_failed_or_cancelled_updates_preserve_the_entire_existing_vault(
        self,
    ) -> None:
        original = json.dumps({"work": {"uri": "old"}, "other": {"uri": URI}})
        for status in [-128, -25293]:
            self.keychain.raw = original
            self.keychain.fail_status = status
            with (
                self.subTest(status=status),
                patch.object(totp, "dialog", return_value={"confirmed": True}),
            ):
                result = self.runner.invoke(
                    totp.main,
                    ["--refresh-secret", "--screenshot", self.image(URI), "work"],
                )
                self.assertNotEqual(result.exit_code, 0)
            self.assertEqual(self.keychain.raw, original)
            self.assertEqual(self.keychain.writes, 0)

    def test_private_dialogue_text_is_sent_only_through_stdin(self) -> None:
        completed = subprocess.CompletedProcess(
            args=[], returncode=0, stdout='{"answer":"work"}', stderr=""
        )
        with patch.object(totp.subprocess, "run", return_value=completed) as execute:
            self.assertEqual(totp.dialog("alias", "LABEL-SECRET"), {"answer": "work"})
        args, kwargs = execute.call_args
        self.assertNotIn("LABEL-SECRET", " ".join(args[0]))
        self.assertIn("LABEL-SECRET", kwargs["input"])

    def test_named_multi_account_refresh_and_conflicting_options_do_not_write(
        self,
    ) -> None:
        files = [
            self.image(URI),
            self.image(URI.replace("synthetic", "second"), "qr2.png"),
        ]
        for args in [
            [
                "--refresh-secret",
                "--screenshot",
                files[0],
                "--screenshot",
                files[1],
                "work",
            ],
            ["--list", "work"],
            ["--screenshot", files[0]],
            [],
        ]:
            with self.subTest(args=args):
                self.assertNotEqual(self.runner.invoke(totp.main, args).exit_code, 0)
        self.assertEqual(self.keychain.writes, 0)


if __name__ == "__main__":
    unittest.main()
