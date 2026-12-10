"""Publish exactly three reviewed production code artifacts to the private ORIO bucket."""
import argparse
from base64 import b64encode
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess

from prepare_base_wallet_gas_paused_deployment import ACCOUNT, BUCKET, MAXIMUM_ZIP_BYTES, REGION, bounded_file
from publish_base_wallet_gas_paused_artifacts import publish
from verify_base_wallet_gas_paused_deployment import HEX, read_aws, require


PREFIXES = {"install": "base-ledger-install", "writer": "base-ledger-writer", "gas": "base-gas-hosted-close"}


def load_publication_review(review, expected_sha):
    raw = bounded_file(review, 65536)
    require(re.fullmatch(HEX, expected_sha) and sha256(raw).hexdigest() == expected_sha,
            "The publication review differs from the approved digest")
    scope = json.loads(raw)
    require((scope["account"], scope["region"], scope["expectedBucketOwner"], scope["existingPrivateBucket"])
            == (ACCOUNT, REGION, ACCOUNT, BUCKET), "Unexpected publication target")
    require(scope["status"] == "EXACT_RELEASE_ARTIFACTS_LOCALLY_VERIFIED_AWAITING_PUBLICATION"
            and scope["financialExecutionEnabled"] is False and scope["awsMutationPerformed"] is False,
            "Expected a local artifact review before AWS publication")
    commit = scope["sourceCommit"]
    require(re.fullmatch(r"[a-f0-9]{40}", commit) and set(scope["packages"]) == PREFIXES.keys(),
            "Expected the three exact production release components")
    artifacts, paths = {}, {}
    for component, prefix in PREFIXES.items():
        item = scope["packages"][component]
        filename = f"orio-base-package-{commit[:7]}-{component}.zip"
        require(item["file"] == filename, f"Unexpected {component} artifact filename")
        path = review.parent / filename
        data = bounded_file(path, MAXIMUM_ZIP_BYTES)
        digest = sha256(data)
        key = f"{prefix}/{digest.hexdigest()}.zip"
        checksum = b64encode(digest.digest()).decode("ascii")
        require((item["sha256"], item["contentLength"], item["objectKey"], item["checksumSha256Base64"])
                == (digest.hexdigest(), len(data), key, checksum)
                and (item["serverSideEncryption"], item["checksumType"], item["ifNoneMatch"], item["newVersionId"])
                == ("AES256", "FULL_OBJECT", "*", None), f"{component} package differs from the approved upload")
        artifacts[component] = {
            "objectKey": key, "sizeBytes": len(data), "checksumSha256Base64": checksum,
            "sha256": digest.hexdigest(),
        }
        paths[component] = path
    return {"sourceCommit": commit, "packages": artifacts}, paths


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("review", type=Path)
    cli.add_argument("approved_review_sha256")
    cli.add_argument("new_report", type=Path)
    cli.add_argument("--apply", action="store_true")
    args = cli.parse_args()
    try:
        require(args.new_report.suffix == ".json" and not args.new_report.exists()
                and args.new_report.parent.is_dir(), "Supply a new JSON report path in an existing directory")
        scope, paths = load_publication_review(args.review, args.approved_review_sha256)
        versions = publish(read_aws, scope, paths) if args.apply else {}
        report = {
            "status": "BASE_RELEASE_S3_VERSIONS_VERIFIED" if args.apply else "BASE_RELEASE_PUBLICATION_INPUTS_VERIFIED",
            "account": ACCOUNT, "region": REGION, "bucket": BUCKET, "sourceCommit": scope["sourceCommit"],
            "reviewSha256": args.approved_review_sha256, "financialExecutionEnabled": False,
            "packages": {name: {**package, "versionId": versions.get(name)} for name, package in scope["packages"].items()},
        }
        with args.new_report.open("x", encoding="utf-8") as file:
            file.write(json.dumps(report, indent=2) + "\n")
        print(report["status"])
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
        cli.exit(1, f"Release artifact publication unavailable. {error}\n")


if __name__ == "__main__":
    main()
