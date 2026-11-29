"""Build a local q2 runner and maintenance bundle; never contact AWS or approve a run."""

import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import stat
import zipfile


ROOT = Path(__file__).resolve().parents[2]
BASE = "7b71967b2763d528dc13c3db7224ac822fd861bf748afeab80b4c5611a78808f"
OMIT = {
    "ORIO_Q2_FOUNDATION_CLOSURE_CHECK_20261129.py",
    "ORIO_Q2_MAINTENANCE_TARGET_READBACK_20261129.py",
    "ORIO_Q2_STAGE_ONLY_20261129.py",
}
REPLACE = {
    "services/control-foundation/scripts/replay-autonomous-qualification.ts",
    "services/control-foundation/src/autonomous-replay-qualification.ts",
}
ADD = {
    "infrastructure/aws/verify-q2-foundation-closure.py",
    "infrastructure/aws/verify-q2-maintenance-target.py",
}
FIXED_TEMPLATE = "infrastructure/aws/autonomous-import-qualification-foundation.json"
FIXED_TEMPLATE_SHA = "d547f4685f46a293f9edc28e83f68e8f19c7a0e9a82e44decd625b37d036da75"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def check_entries(infos):
    names = [i.filename for i in infos]
    require(len(names) == len({n.lower() for n in names}) and len(names) <= 3500
            and sum(i.file_size for i in infos) <= 40 * 1024 * 1024, "Invalid base archive inventory")
    for i in infos:
        n = i.filename
        require(i.orig_filename == n and re.fullmatch(r"[A-Za-z0-9@._/+~-]+", n) and not PurePosixPath(n).is_absolute()
                and all(part not in ("", ".", "..") for part in n.split("/"))
                and not (i.flag_bits & 1) and stat.S_IFMT(i.external_attr >> 16) in (0, stat.S_IFREG),
                "Unsafe base archive entry")
    return set(names)


def build(base, output, root=ROOT):
    require(base.is_file() and not base.is_symlink() and base.stat().st_size <= 4 * 1024 * 1024
            and sha(base.read_bytes()) == BASE, "Expected exact previously verified maintenance bundle")
    require(output.suffix == ".zip" and not output.exists(), "Choose a new ZIP output")
    added = {name: (root / name).read_bytes() for name in sorted(REPLACE | ADD)}
    with zipfile.ZipFile(base) as archive:
        names = check_entries(archive.infolist())
        require(len(names) == 3048 and (OMIT | REPLACE | {FIXED_TEMPLATE}) <= names
                and not (ADD & names) and sha(archive.read(FIXED_TEMPLATE)) == FIXED_TEMPLATE_SHA,
                "Unexpected base bundle layout or foundation template")
        members = (names - OMIT) | ADD
        with zipfile.ZipFile(output, "x", compression=zipfile.ZIP_DEFLATED) as frozen:
            for name in sorted(members):
                data = added[name] if name in added else archive.read(name)
                info = zipfile.ZipInfo(name, (2026, 1, 1, 0, 0, 0))
                info.compress_type = zipfile.ZIP_DEFLATED
                info.external_attr = 0o100600 << 16
                frozen.writestr(info, data, compresslevel=9)
    with zipfile.ZipFile(output) as frozen:
        require(check_entries(frozen.infolist()) == members and frozen.testzip() is None,
                "Cannot verify the resulting archive")
    return {
        "status": "LOCAL_Q2_RETRY_BUNDLE_NOT_AUTHORIZED",
        "file": output.name, "sha256": sha(output.read_bytes()), "entries": len(members), "baseSha256": BASE,
        "changed": {name: sha(raw) for name, raw in added.items()}, "omittedPriorRunTools": sorted(OMIT),
        "requiresNewStackBinding": True, "deployed": False, "replayStarted": False,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("base", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    try:
        print(json.dumps(build(args.base, args.output), indent=2))
    except (OSError, ValueError, KeyError, zipfile.BadZipFile) as err:
        parser.exit(1, f"Retry bundle not verified: {err}\n")


if __name__ == "__main__":
    main()
