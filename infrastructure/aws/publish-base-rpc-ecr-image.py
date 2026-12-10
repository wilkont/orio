"""Validate an approved OCI archive locally and optionally publish its exact manifest to private ECR."""

import argparse
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import tarfile
from tempfile import TemporaryDirectory

verifier = runpy.run_path(str(Path(__file__).with_name("verify-base-rpc-ecr-image.py")))
ACCOUNT, REGION, REPOSITORY = (verifier[key] for key in ("ACCOUNT", "REGION", "REPOSITORY"))
require = verifier["require"]
COMMON = ("--registry-id", ACCOUNT, "--repository-name", REPOSITORY)
MAX_ARCHIVE = 64 * 1024 * 1024


def read_archive(path, review):
    require(path.is_file() and not path.is_symlink() and path.name == review["archive"], "Unexpected archive path")
    with path.open("rb") as source:
        data = source.read(MAX_ARCHIVE + 1)
    require(0 < len(data) <= MAX_ARCHIVE and len(data) == review["archiveBytes"]
            and sha256(data).hexdigest() == review["archiveSha256"], "OCI archive differs from the review")
    with tarfile.open(fileobj=BytesIO(data), mode="r:") as archive:
        entries = archive.getmembers()
        members = {entry.name: entry for entry in entries}
        require(len(members) == len(entries), "Duplicate archive entry")

        def read_member(name, size_limit):
            entry = members[name]
            require(entry.isfile() and 0 < entry.size <= size_limit, "Unexpected OCI entry size or type")
            return archive.extractfile(entry).read()

        def read_blob(descriptor):
            digest = descriptor["digest"]
            require(re.fullmatch(verifier["DIGEST"], digest), "Invalid OCI digest")
            blob = read_member("blobs/sha256/" + digest.removeprefix("sha256:"), MAX_ARCHIVE)
            require(len(blob) == descriptor["size"] and "sha256:" + sha256(blob).hexdigest() == digest,
                    "OCI blob differs from its descriptor")
            return blob

        index = json.loads(read_member("index.json", 65536))
        [image] = index["manifests"]
        require(image["platform"] == {"architecture": "amd64", "os": "linux"}
                and image["mediaType"] == verifier["OCI_MANIFEST"] and image["digest"] == review["runtimeManifest"],
                "OCI index differs from the reviewed image")
        manifest_bytes = read_blob(image)
        manifest = json.loads(manifest_bytes)
        require(manifest["schemaVersion"] == 2 and manifest["mediaType"] == verifier["OCI_MANIFEST"]
                and manifest["config"]["digest"] == review["configDigest"]
                and len(manifest["layers"]) == review["verifiedOciLayers"], "OCI manifest differs from the review")
        blobs = {descriptor["digest"]: read_blob(descriptor) for descriptor in [manifest["config"], *manifest["layers"]]}
        require(len(blobs) == len(manifest["layers"]) + 1, "Duplicate OCI blob digest")
    return manifest_bytes, blobs


def publish(aws, review_bytes, review_sha, review, manifest, blobs):
    verifier["verify_private_registry"](aws)
    digest, tag = review["runtimeManifest"], review["proposedTag"]
    current = aws("ecr", "batch-get-image", *COMMON, "--image-ids", f"imageTag={tag}")
    if current.get("images"):
        return verifier["verify_gateway_image"](review_bytes, review_sha, aws)
    require(current.get("images") == [] and len(current.get("failures", ())) == 1
            and current["failures"][0]["failureCode"] == "ImageNotFound", "Could not establish that the tag is absent")
    availability = aws("ecr", "batch-check-layer-availability", *COMMON, "--layer-digests", *blobs)
    require(not availability.get("failures"), "Could not determine registry blob availability")
    states = {item["layerDigest"]: item["layerAvailability"] for item in availability["layers"]}
    require(states.keys() == blobs.keys() and set(states.values()) <= {"AVAILABLE", "UNAVAILABLE"},
            "Unexpected registry blob availability")
    with TemporaryDirectory(prefix="orio-ecr-transfer-") as directory:
        part_path = Path(directory) / "layer-part"
        for blob_digest, blob in blobs.items():
            if states[blob_digest] == "AVAILABLE":
                continue
            upload = aws("ecr", "initiate-layer-upload", *COMMON)
            upload_id, chunk = upload["uploadId"], upload["partSize"]
            require(re.fullmatch(r"[0-9a-fA-F-]{36}", upload_id)
                    and 0 < chunk <= 20 * 1024 * 1024, "Invalid registry upload session")
            for start in range(0, len(blob), chunk):
                part = blob[start:start + chunk]
                end = start + len(part) - 1
                part_path.write_bytes(part)
                result = aws("ecr", "upload-layer-part", *COMMON, "--upload-id", upload_id,
                             "--part-first-byte", str(start), "--part-last-byte", str(end),
                             "--layer-part-blob", "fileb://" + str(part_path))
                require(result["lastByteReceived"] == end, "Registry did not acknowledge the full blob part")
            result = aws("ecr", "complete-layer-upload", *COMMON, "--upload-id", upload_id, "--layer-digests", blob_digest)
            require(result["layerDigest"] == blob_digest, "Registry blob digest differs")
        manifest_path = Path(directory) / "manifest.json"
        manifest_path.write_bytes(manifest)
        try:
            aws("ecr", "put-image", *COMMON, "--image-tag", tag, "--image-digest", digest,
                "--image-manifest-media-type", verifier["OCI_MANIFEST"], "--image-manifest", "file://" + str(manifest_path))
        except subprocess.SubprocessError:
            # Reconcile an ambiguous response without retrying the immutable tag publication.
            pass
    return verifier["verify_gateway_image"](review_bytes, review_sha, aws)


def aws_call(service, operation, *args):
    result = subprocess.run(
        ["aws", service, operation, *args, "--region", REGION, "--output", "json", "--no-cli-pager"],
        capture_output=True, check=True, timeout=45,
        env={**os.environ, "AWS_IGNORE_CONFIGURED_ENDPOINT_URLS": "true", "AWS_MAX_ATTEMPTS": "1"},
    )
    return json.loads(result.stdout)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("review", type=Path)
    parser.add_argument("review_sha256")
    parser.add_argument("archive", type=Path)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    try:
        with args.review.open("rb") as source:
            review_bytes = source.read(32769)
        review = verifier["load_review"](review_bytes, args.review_sha256)
        manifest, blobs = read_archive(args.archive, review)
        result = {"status": "ORIO_GATEWAY_OCI_PUBLICATION_DRY_RUN_MATCHES", "imageDigest": review["runtimeManifest"],
                  "archiveSha256": review["archiveSha256"], "verifiedBlobs": len(blobs), "awsWrites": 0}
        if args.apply:
            result = publish(aws_call, review_bytes, args.review_sha256, review, manifest, blobs)
        print(json.dumps(result))
    except (KeyError, TypeError, ValueError, OSError, tarfile.TarError, subprocess.SubprocessError) as error:
        parser.exit(1, f"Gateway image publication could not be verified. {error}\n")


if __name__ == "__main__":
    main()
