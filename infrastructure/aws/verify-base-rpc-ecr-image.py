"""Verify the exact ORIO gateway image and immutable ECR tag with AWS reads."""
import argparse
from datetime import datetime, timezone
from hashlib import sha256
import json
from pathlib import Path
import re
import runpy
import subprocess

foundation = runpy.run_path(str(Path(__file__).with_name("verify-base-ledger-foundation.py")))
ACCOUNT, REGION = foundation["ACCOUNT"], foundation["REGION"]
require = foundation["require"]
REPOSITORY = "orio/base-rpc-gateway"
URI = f"{ACCOUNT}.dkr.ecr.{REGION}.amazonaws.com/{REPOSITORY}"
OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json"
HEX = r"[a-f0-9]{64}"
DIGEST = "sha256:" + HEX


def load_review(reviewed_bytes, expected_sha):
    require(0 < len(reviewed_bytes) <= 32768 and re.fullmatch(HEX, expected_sha)
            and sha256(reviewed_bytes).hexdigest() == expected_sha, "Review digest differs")
    review = json.loads(reviewed_bytes)
    tag, image_digest, config_digest = (review[key] for key in ("proposedTag", "runtimeManifest", "configDigest"))
    require(review["targetRepository"] == URI and re.fullmatch(r"[a-f0-9]{7,40}-linux-amd64", tag)
            and re.fullmatch(r"[a-f0-9]{40}", review["sourceCommit"])
            and review["sourceCommit"].startswith(tag.removesuffix("-linux-amd64"))
            and re.fullmatch(DIGEST, image_digest) and re.fullmatch(DIGEST, config_digest),
            "Review does not pin the expected registry, source tag and OCI image")
    return review


def verify_private_registry(aws):
    require(aws("sts", "get-caller-identity")["Account"] == ACCOUNT, "Unexpected AWS account")
    repos = aws("ecr", "describe-repositories", "--registry-id", ACCOUNT, "--repository-names", REPOSITORY)
    require(not repos.get("nextToken") and len(repos["repositories"]) == 1, "Expected exactly one repository")
    repo = repos["repositories"][0]
    require((repo["registryId"], repo["repositoryName"], repo["repositoryUri"], repo["repositoryArn"]) ==
            (ACCOUNT, REPOSITORY, URI, f"arn:aws:ecr:{REGION}:{ACCOUNT}:repository/{REPOSITORY}")
            and repo["imageTagMutability"] == "IMMUTABLE" and not repo.get("imageTagMutabilityExclusionFilters")
            and repo["imageScanningConfiguration"]["scanOnPush"] is True
            and repo["encryptionConfiguration"] == {"encryptionType": "AES256"},
            "Registry identity or reviewed controls differ")


def verify_gateway_image(reviewed_bytes, expected_sha, aws=foundation["aws_read"]):
    review = load_review(reviewed_bytes, expected_sha)
    tag, image_digest, config_digest = (review[key] for key in ("proposedTag", "runtimeManifest", "configDigest"))
    verify_private_registry(aws)
    common = ("--registry-id", ACCOUNT, "--repository-name", REPOSITORY)
    details = aws("ecr", "describe-images", *common, "--image-ids", f"imageTag={tag}")
    require(not details.get("nextToken") and len(details["imageDetails"]) == 1, "Expected exactly one tagged image")
    image = details["imageDetails"][0]
    require((image["registryId"], image["repositoryName"], image["imageDigest"], image["imageManifestMediaType"]) ==
            (ACCOUNT, REPOSITORY, image_digest, OCI_MANIFEST) and tag in image["imageTags"],
            "Immutable tag or image media type differs")

    response = aws("ecr", "batch-get-image", *common, "--image-ids", f"imageDigest={image_digest}",
                   "--accepted-media-types", OCI_MANIFEST)
    require(not response.get("failures") and len(response["images"]) == 1, "Expected exactly one image manifest")
    entry = response["images"][0]
    require((entry["registryId"], entry["repositoryName"], entry["imageId"]["imageDigest"],
             entry["imageManifestMediaType"]) == (ACCOUNT, REPOSITORY, image_digest, OCI_MANIFEST),
            "ECR manifest identity differs")
    raw = entry["imageManifest"].encode("utf-8")
    require(len(raw) <= 65536 and "sha256:" + sha256(raw).hexdigest() == image_digest,
            "ECR manifest bytes differ from the reviewed OCI archive")
    manifest = json.loads(raw)
    require(manifest["schemaVersion"] == 2 and manifest["mediaType"] == OCI_MANIFEST
            and manifest["config"]["digest"] == config_digest, "ECR image configuration differs")

    return {"status": "BASE_RPC_GATEWAY_ECR_IMAGE_MATCHES_REVIEW", "account": ACCOUNT, "region": REGION,
            "reviewSha256": expected_sha, "sourceCommit": review["sourceCommit"], "tag": tag,
            "imageDigest": image_digest, "configDigest": config_digest,
            "imageReference": f"{URI}@{image_digest}", "gatewayTemplateParameter": image_digest.removeprefix("sha256:"),
            "observedAt": datetime.now(timezone.utc).isoformat(), "gatewayDeployed": False,
            "providerAccessVerified": False, "financialExecutionEnabled": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("review", type=Path)
    parser.add_argument("review_sha256")
    args = parser.parse_args()
    try:
        with args.review.open("rb") as source:
            data = source.read(32769)
        print(json.dumps(verify_gateway_image(data, args.review_sha256)))
    except (AttributeError, KeyError, TypeError, ValueError, OSError, subprocess.SubprocessError):
        parser.exit(1, "Gateway image could not be verified against the exact AWS registry and pinned review.\n")


if __name__ == "__main__":
    main()
