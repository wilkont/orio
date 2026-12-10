from base64 import b64encode
from hashlib import sha256
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import publish_base_release_artifacts as publisher


class ReleaseArtifactPublicationTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.review = self.root / "review.json"
        self.commit = "a" * 40
        self.scope = {
            "account": publisher.ACCOUNT, "region": publisher.REGION,
            "expectedBucketOwner": publisher.ACCOUNT, "existingPrivateBucket": publisher.BUCKET,
            "status": "EXACT_RELEASE_ARTIFACTS_LOCALLY_VERIFIED_AWAITING_PUBLICATION",
            "financialExecutionEnabled": False, "awsMutationPerformed": False,
            "sourceCommit": self.commit, "packages": {},
        }
        for component, prefix in publisher.PREFIXES.items():
            filename = f"orio-base-package-{self.commit[:7]}-{component}.zip"
            payload = component.encode()
            digest = sha256(payload)
            (self.root / filename).write_bytes(payload)
            self.scope["packages"][component] = {
                "file": filename, "sha256": digest.hexdigest(), "contentLength": len(payload),
                "objectKey": f"{prefix}/{digest.hexdigest()}.zip",
                "checksumSha256Base64": b64encode(digest.digest()).decode(),
                "serverSideEncryption": "AES256", "checksumType": "FULL_OBJECT",
                "ifNoneMatch": "*", "newVersionId": None,
            }

    def write_review(self):
        raw = json.dumps(self.scope).encode()
        self.review.write_bytes(raw)
        return sha256(raw).hexdigest()

    def test_dry_run_binds_all_three_objects_without_aws(self):
        output = self.root / "report.json"
        with patch("sys.argv", ["publish", str(self.review), self.write_review(), str(output)]), \
                patch.object(publisher, "publish") as put:
            publisher.main()
            put.assert_not_called()
        report = json.loads(output.read_bytes())
        self.assertEqual(report["sourceCommit"], self.commit)
        self.assertEqual(set(report["packages"]), publisher.PREFIXES.keys())
        self.assertTrue(all(item["versionId"] is None for item in report["packages"].values()))

    def test_rejects_retargeted_object_even_with_matching_review_digest(self):
        self.scope["packages"]["gas"]["objectKey"] = self.scope["packages"]["writer"]["objectKey"]
        with self.assertRaisesRegex(ValueError, "gas package differs"):
            publisher.load_publication_review(self.review, self.write_review())

    def test_rejects_changed_local_artifact_and_extra_component(self):
        filename = self.scope["packages"]["writer"]["file"]
        (self.root / filename).write_bytes(b"unsigned change")
        with self.assertRaisesRegex(ValueError, "writer package differs"):
            publisher.load_publication_review(self.review, self.write_review())
        self.scope["packages"]["extra"] = {}
        with self.assertRaisesRegex(ValueError, "three exact"):
            publisher.load_publication_review(self.review, self.write_review())


if __name__ == "__main__":
    unittest.main()
