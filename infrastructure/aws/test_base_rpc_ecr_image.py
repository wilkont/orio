from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path
import runpy
import unittest

module = runpy.run_path(str(Path(__file__).with_name("verify-base-rpc-ecr-image.py")))
verify = module["verify_gateway_image"]
account, repo, uri, media = (module[k] for k in ("ACCOUNT", "REPOSITORY", "URI", "OCI_MANIFEST"))


class GatewayEcrReadbackTests(unittest.TestCase):
    def setUp(self):
        self.config = "sha256:" + "c" * 64
        self.raw = json.dumps({"schemaVersion": 2, "mediaType": media, "config": {"digest": self.config}, "layers": []})
        self.image = "sha256:" + sha256(self.raw.encode()).hexdigest()
        self.tag = "abcdef1-linux-amd64"
        self.review = {"targetRepository": uri, "runtimeManifest": self.image, "configDigest": self.config,
                       "proposedTag": self.tag, "sourceCommit": "abcdef1" + "0" * 33}
        self.reads = {
            ("sts", "get-caller-identity"): {"Account": account},
            ("ecr", "describe-repositories", "--registry-id", account, "--repository-names", repo): {
                "repositories": [{"registryId": account, "repositoryName": repo, "repositoryUri": uri,
                    "repositoryArn": f"arn:aws:ecr:us-east-1:{account}:repository/{repo}",
                    "imageTagMutability": "IMMUTABLE", "imageScanningConfiguration": {"scanOnPush": True},
                    "encryptionConfiguration": {"encryptionType": "AES256"}}]},
            ("ecr", "describe-images", "--registry-id", account, "--repository-name", repo,
             "--image-ids", f"imageTag={self.tag}"): {"imageDetails": [{"registryId": account, "repositoryName": repo,
                 "imageDigest": self.image, "imageManifestMediaType": media, "imageTags": [self.tag]}]},
            ("ecr", "batch-get-image", "--registry-id", account, "--repository-name", repo,
             "--image-ids", f"imageDigest={self.image}", "--accepted-media-types", media): {
                "images": [{"registryId": account, "repositoryName": repo, "imageId": {"imageDigest": self.image},
                            "imageManifestMediaType": media, "imageManifest": self.raw}], "failures": []}
        }
        self.calls = []

    def aws(self, *args):
        self.calls.append(args)
        return deepcopy(self.reads[args])

    def check(self, digest=None):
        body = json.dumps(self.review).encode()
        return verify(body, digest or sha256(body).hexdigest(), self.aws)

    def test_registry_readback_emits_the_immutable_task_image(self):
        result = self.check()
        self.assertEqual(result["imageReference"], f"{uri}@{self.image}")
        self.assertEqual(result["gatewayTemplateParameter"], self.image.removeprefix("sha256:"))
        self.assertFalse(result["financialExecutionEnabled"])
        self.assertEqual(self.calls, list(self.reads))

    def test_wrong_review_fails_before_aws(self):
        with self.assertRaisesRegex(ValueError, "Review digest"):
            self.check("0" * 64)
        self.review["sourceCommit"] = "0" * 40
        with self.assertRaisesRegex(ValueError, "source tag"):
            self.check()
        self.assertEqual(self.calls, [])

    def test_changed_registry_tag_mapping_or_manifest_bytes_fail_closed(self):
        registry = next(value["repositories"][0] for value in self.reads.values() if "repositories" in value)
        registry["imageTagMutability"] = "MUTABLE"
        with self.assertRaisesRegex(ValueError, "controls differ"):
            self.check()
        registry["imageTagMutability"] = "IMMUTABLE"
        image = next(value["imageDetails"][0] for value in self.reads.values() if "imageDetails" in value)
        image["imageDigest"] = "sha256:" + "0" * 64
        with self.assertRaisesRegex(ValueError, "Immutable tag"):
            self.check()
        image["imageDigest"] = self.image
        manifest = next(value["images"][0] for value in self.reads.values() if "images" in value)
        manifest["imageManifest"] = self.raw + "\n"
        with self.assertRaisesRegex(ValueError, "manifest bytes"):
            self.check()

    def test_missing_or_unexpected_result_cannot_pass(self):
        result = next(value for value in self.reads.values() if "images" in value)
        result["failures"].append({"failureCode": "ImageNotFound"})
        with self.assertRaisesRegex(ValueError, "exactly one image manifest"):
            self.check()
