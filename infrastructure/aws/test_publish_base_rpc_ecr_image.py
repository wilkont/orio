from hashlib import sha256
import json
from pathlib import Path
import runpy
import subprocess
import unittest

import test_base_rpc_ecr_image as ecr_test


publisher = runpy.run_path(str(Path(__file__).with_name("publish-base-rpc-ecr-image.py")))


class GatewayPublicationTests(unittest.TestCase):
    def test_uploads_missing_blob_parts_then_reconciles_manifest_without_retrying(self):
        fixture = ecr_test.GatewayEcrReadbackTests()
        fixture.setUp()
        review = json.dumps(fixture.review).encode()
        manifest = fixture.raw.encode()
        blobs = {fixture.config: b"1234567", "sha256:" + "b" * 64: b"already stored"}
        uploaded_parts = []
        published = []
        finalized = []
        upload_id = "11111111-1111-4111-8111-111111111111"

        def option(args, name):
            return args[args.index(name) + 1]

        def aws(service, action, *args):
            if action == "batch-get-image" and args[-1] == f"imageTag={fixture.tag}":
                if published:
                    return {"images": [{}]}
                return {"images": [], "failures": [{"failureCode": "ImageNotFound"}]}
            if action == "batch-check-layer-availability":
                return {"failures": [], "layers": [
                    {"layerDigest": digest, "layerAvailability": "UNAVAILABLE" if digest == fixture.config else "AVAILABLE"}
                    for digest in blobs
                ]}
            if action == "initiate-layer-upload":
                return {"uploadId": upload_id, "partSize": 4}
            if action == "upload-layer-part":
                self.assertEqual(option(args, "--upload-id"), upload_id)
                first, last = (int(option(args, name)) for name in ("--part-first-byte", "--part-last-byte"))
                uploaded_parts.append((first, last, Path(option(args, "--layer-part-blob")[8:]).read_bytes()))
                return {"lastByteReceived": last}
            if action == "complete-layer-upload":
                finalized.append(option(args, "--layer-digests"))
                return {"layerDigest": finalized[-1]}
            if action == "put-image":
                self.assertEqual(option(args, "--image-digest"), fixture.image)
                self.assertEqual(option(args, "--image-tag"), fixture.tag)
                published.append(Path(option(args, "--image-manifest")[7:]).read_bytes())
                raise subprocess.TimeoutExpired("aws put-image", 45)
            return fixture.aws(service, action, *args)

        for _ in range(2):
            result = publisher["publish"](aws, review, sha256(review).hexdigest(), fixture.review, manifest, blobs)
            self.assertEqual(result["imageDigest"], fixture.image)
        self.assertEqual(uploaded_parts, [(0, 3, b"1234"), (4, 6, b"567")])
        self.assertEqual(finalized, [fixture.config])
        self.assertEqual(published, [manifest])
