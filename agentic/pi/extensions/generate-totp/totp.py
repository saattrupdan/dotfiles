# /// script
# requires-python = ">=3.12"
# dependencies = ["click>=8.1,<9", "pyobjc-framework-Security>=12,<13", "pillow>=11,<13", "pyotp>=2.9,<3", "zxing-cpp>=2.3,<3"]
# ///

"""Private local TOTP import and generation; stdout contains safe JSON only."""

import base64
import fcntl
import hashlib
import json
import resource
import signal
import subprocess
import sys
import time
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import click
import pyotp
import Security
import zxingcpp
from PIL import Image, ImageOps

SERVICE = "local.private-totp"
ACCOUNT = "vault-v1"
type Entry = dict[str, str]
type Fields = dict[int, list[int | bytes]]


@click.command()
@click.argument("name", required=False)
@click.option("--list", "listing", is_flag=True, help="List available key names.")
@click.option(
    "--refresh-secret", is_flag=True, help="Import or replace secrets locally."
)
@click.option(
    "--screenshot", "screenshots", multiple=True, type=click.Path(path_type=Path)
)
def main(
    name: str | None, listing: bool, refresh_secret: bool, screenshots: tuple[Path, ...]
) -> None:
    """Generate NAME's current code, or manage accounts without revealing secrets."""
    if sys.platform != "darwin":
        raise ValueError("macOS required")
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    if (listing and (name or refresh_secret or screenshots)) or (
        screenshots and not refresh_secret
    ):
        raise ValueError("Incompatible options")
    if name is not None and not valid_alias(name):
        raise ValueError("Invalid name")
    if listing:
        result = {"status": "listed", "names": sorted(read_vault())}
    elif refresh_secret:
        result = refresh(screenshots, name)
    elif name:
        vault = read_vault()
        if name not in vault:
            raise ValueError("Unknown key")
        otp = pyotp.parse_uri(vault[name]["uri"])
        if type(otp) is not pyotp.TOTP:
            raise TypeError("Not TOTP")
        now = int(time.time())
        result = {
            "status": "generated",
            "name": name,
            "code": otp.at(now),
            "valid_for": otp.interval - now % otp.interval,
        }
    else:
        raise ValueError("A key name or option is required")
    print(json.dumps(result))


def refresh(screenshots: tuple[Path, ...], name: str | None) -> dict[str, object]:
    """Collect local confirmation before writing the existing Keychain vault."""
    cancelled: dict[str, object] = {"status": "cancelled", "names": []}
    if not screenshots:
        selection = dialog("files", "Select your TOTP QR screenshots")
        if selection.get("cancelled"):
            return cancelled
        paths = selection.get("paths")
        if not isinstance(paths, list) or not all(isinstance(p, str) for p in paths):
            raise ValueError("Invalid selection")
        screenshots = tuple(Path(p) for p in paths)
    entries = decode_images(screenshots)
    if name and len(entries) != 1:
        raise ValueError("A named refresh requires exactly one account")
    cache = Path.home() / "Library" / "Caches" / "pi-generate-totp"
    cache.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (cache / "vault.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        vault = read_vault()
        pending: dict[str, dict[str, str]] = {}
        for index, entry in enumerate(entries, start=1):
            alias = name
            while alias is None or not valid_alias(alias) or alias in pending:
                answer = dialog(
                    "alias",
                    f"Account {index} of {len(entries)}: {entry['label']}\nChoose a non-sensitive key name (letters, digits, - or _). Existing names will be replaced only after confirmation.",
                )
                if answer.get("cancelled"):
                    return cancelled
                value = answer.get("answer")
                alias = value.strip() if isinstance(value, str) else None
            pending[alias] = {"uri": entry["uri"]}
        replaced = sorted(pending.keys() & vault.keys())
        message = f"Save TOTP keys: {', '.join(pending)}."
        if replaced:
            message += f"\nREPLACE existing secrets for: {', '.join(replaced)}."
        message += "\nSecrets stay in macOS Keychain. QR screenshots are not deleted."
        if dialog("confirm", message).get("confirmed") is not True:
            return cancelled
        vault.update(pending)
        Keychain().set_password(SERVICE, ACCOUNT, json.dumps(vault))
        return {"status": "saved", "names": list(pending)}


class Keychain:
    """Use native in-place updates so a failed write cannot delete the vault."""

    def get_password(self, service: str, account: str) -> str | None:
        query = self.query(service, account)
        query.update(
            {
                Security.kSecReturnData: True,
                Security.kSecMatchLimit: Security.kSecMatchLimitOne,
            }
        )
        status, data = Security.SecItemCopyMatching(query, None)
        if status == Security.errSecItemNotFound:
            return None
        if status != Security.errSecSuccess:
            raise RuntimeError("Keychain read failed")
        return bytes(data).decode("utf-8")

    def set_password(self, service: str, account: str, value: str) -> None:
        query = self.query(service, account)
        attributes = {Security.kSecValueData: value.encode("utf-8")}
        status = Security.SecItemUpdate(query, attributes)
        if status == Security.errSecItemNotFound:
            status, _ = Security.SecItemAdd(query | attributes, None)
        if status != Security.errSecSuccess:
            raise RuntimeError("Keychain write failed")

    @staticmethod
    def query(service: str, account: str) -> dict[str, object]:
        return {
            Security.kSecClass: Security.kSecClassGenericPassword,
            Security.kSecAttrService: service,
            Security.kSecAttrAccount: account,
        }


def valid_alias(value: str) -> bool:
    return (
        bool(value) and value.isascii() and all(c.isalnum() or c in "-_" for c in value)
    )


def read_vault() -> dict[str, dict[str, str]]:
    raw = Keychain().get_password(SERVICE, ACCOUNT)
    if raw is None:
        return {}
    value = json.loads(raw)
    if not isinstance(value, dict) or not all(
        isinstance(k, str)
        and valid_alias(k)
        and isinstance(v, dict)
        and isinstance(v.get("uri"), str)
        for k, v in value.items()
    ):
        raise ValueError("Invalid vault")
    return value


def decode_images(paths: tuple[Path, ...]) -> list[Entry]:
    entries: list[Entry] = []
    batches: dict[int, tuple[int, set[int]]] = {}
    seen: set[str] = set()
    for path in paths:
        with Image.open(path.expanduser()) as source:
            decoded = zxingcpp.read_barcodes(
                ImageOps.exif_transpose(source).convert("RGB"),
                formats=zxingcpp.BarcodeFormat.QRCode,
            )
        if not decoded:
            raise ValueError("No readable QR")
        for barcode in decoded:
            uri = barcode.text
            if uri in seen:
                continue
            seen.add(uri)
            parsed, batch = decode_uri(uri)
            entries.extend(parsed)
            if batch:
                batch_id, size, index = batch
                old_size, indices = batches.setdefault(batch_id, (size, set()))
                if old_size != size or index in indices:
                    raise ValueError("Inconsistent export batch")
                indices.add(index)
    if any(indices != set(range(size)) for size, indices in batches.values()):
        raise ValueError("Incomplete Google export")
    if not entries:
        raise ValueError("No TOTP accounts")
    return entries


_DIALOG_SCRIPT = """
function run() {
    const app = Application.currentApplication();
    app.includeStandardAdditions = true;
    const [kind, prompt] = __PAYLOAD__;
    try {
        if (kind === "files") {
            const files = app.chooseFile({withPrompt: prompt, multipleSelectionsAllowed: true});
            return JSON.stringify({paths: files.map(file => file.toString())});
        }
        const options = kind === "alias"
            ? {defaultAnswer: "", buttons: ["Cancel", "Continue"], defaultButton: "Continue", cancelButton: "Cancel", givingUpAfter: 300}
            : {buttons: ["Cancel", "Save"], defaultButton: "Cancel", cancelButton: "Cancel", givingUpAfter: 300};
        const result = app.displayDialog(prompt, options);
        if (result.gaveUp) return JSON.stringify({cancelled: true});
        return JSON.stringify(kind === "alias" ? {answer: result.textReturned} : {confirmed: true});
    } catch (error) {
        if (error.errorNumber === -128) return JSON.stringify({cancelled: true});
        throw error;
    }
}
"""


def dialog(kind: str, prompt: str) -> dict[str, object]:
    result = subprocess.run(
        ["/usr/bin/osascript", "-l", "JavaScript", "-"],
        input=_DIALOG_SCRIPT.replace("__PAYLOAD__", json.dumps([kind, prompt])),
        capture_output=True,
        text=True,
        timeout=310,
        check=False,
    )
    if result.returncode:
        raise RuntimeError("Local dialogue unavailable")
    value = json.loads(result.stdout)
    if not isinstance(value, dict):
        raise TypeError("Invalid dialogue result")
    return value


def decode_uri(uri: str) -> tuple[list[Entry], tuple[int, int, int] | None]:
    """Decode standard TOTP or Google migration data without external requests."""
    parsed = urlparse(uri)
    if parsed.scheme == "otpauth" and parsed.netloc == "totp":
        otp = pyotp.parse_uri(uri)
        if type(otp) is not pyotp.TOTP or otp.digits not in (6, 8) or otp.interval <= 0:
            raise ValueError("Unsupported TOTP")
        otp.now()
        return [{"label": f"{otp.issuer or ''}: {otp.name}", "uri": uri}], None
    if parsed.scheme != "otpauth-migration" or parsed.netloc != "offline":
        raise ValueError("Unsupported QR format")
    data = parse_qs(parsed.query, strict_parsing=True).get("data", [])
    if len(data) != 1:
        raise ValueError("Invalid migration data")
    encoded = data[0]
    payload = fields(
        base64.b64decode(encoded + "=" * (-len(encoded) % 4), validate=True)
    )
    if number(payload, 2, 0) != 1:
        raise ValueError("Unsupported migration version")
    size = number(payload, 3, 0)
    index = number(payload, 4, 0)
    if not 1 <= size <= 1000 or not 0 <= index < size:
        raise ValueError("Invalid batch")
    batch = (number(payload, 5, 0), size, index)
    entries: list[Entry] = []
    for raw in payload.get(1, []):
        if not isinstance(raw, bytes):
            raise TypeError("Invalid account")
        account = fields(raw)
        if number(account, 6, 0) != 2:
            raise click.ClickException(
                "Export contains a non-TOTP account. Nothing saved."
            )
        digests = {1: hashlib.sha1, 2: hashlib.sha256, 3: hashlib.sha512}
        digest = digests[number(account, 4, 0)]
        digits = {1: 6, 2: 8}[number(account, 5, 0)]
        secret = blob(account, 1)
        if not secret:
            raise ValueError("Empty secret")
        name = blob(account, 2).decode("utf-8")
        issuer = blob(account, 3).decode("utf-8")
        otp = pyotp.TOTP(
            base64.b32encode(secret).decode("ascii"), digits=digits, digest=digest
        )
        uri = otp.provisioning_uri(name=name or "account", issuer_name=issuer or None)
        entries.append({"label": f"{issuer}: {name}", "uri": uri})
    return entries, batch


def fields(data: bytes) -> Fields:
    result: Fields = {}
    offset = 0
    while offset < len(data):
        tag, offset = varint(data, offset)
        field, wire = tag >> 3, tag & 7
        if not field:
            raise ValueError("Invalid protobuf field")
        if wire == 0:
            value, offset = varint(data, offset)
        elif wire == 2:
            length, offset = varint(data, offset)
            end = offset + length
            if end > len(data):
                raise ValueError("Truncated protobuf")
            value = data[offset:end]
            offset = end
        elif wire in (1, 5):
            offset += 8 if wire == 1 else 4
            if offset > len(data):
                raise ValueError("Truncated protobuf")
            continue
        else:
            raise ValueError("Unsupported protobuf wire type")
        result.setdefault(field, []).append(value)
    return result


def varint(data: bytes, offset: int) -> tuple[int, int]:
    value = 0
    for shift in range(0, 70, 7):
        if offset >= len(data):
            raise ValueError("Truncated varint")
        byte = data[offset]
        offset += 1
        value |= (byte & 127) << shift
        if not byte & 128:
            return value, offset
    raise ValueError("Oversized varint")


def number(data: Fields, key: int, default: int) -> int:
    values = data.get(key, [default])
    if len(values) != 1 or not isinstance(values[0], int):
        raise ValueError("Invalid numeric field")
    return values[0]


def blob(data: Fields, key: int) -> bytes:
    values = data.get(key, [b""])
    if len(values) != 1 or not isinstance(values[0], bytes):
        raise ValueError("Invalid byte field")
    return values[0]


def private_error(
    _kind: type[BaseException], _error: BaseException, _traceback: object
) -> None:
    print(
        "TOTP operation failed. Check the key name, QR screenshots (including every Google export batch image), and macOS Keychain access. A named refresh must contain exactly one account. No diagnostic details are exposed.",
        file=sys.stderr,
    )


def cancel(_signal: int, _frame: object) -> None:
    raise KeyboardInterrupt


if __name__ == "__main__":
    sys.excepthook = private_error
    signal.signal(signal.SIGTERM, cancel)
    try:
        main(standalone_mode=False)
    except (click.ClickException, click.Abort, KeyboardInterrupt, EOFError):
        print(
            "TOTP operation cancelled or invalid options. No diagnostic details are exposed.",
            file=sys.stderr,
        )
        sys.exit(1)
