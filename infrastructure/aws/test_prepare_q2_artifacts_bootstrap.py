from importlib.util import module_from_spec, spec_from_file_location
import hashlib
import json
from pathlib import Path
import unittest
from unittest.mock import patch

spec = spec_from_file_location("q2_artifacts", Path(__file__).with_name("prepare-q2-artifacts-bootstrap.py"))
q2 = module_from_spec(spec)
spec.loader.exec_module(q2)
original = Path(__file__).with_name(Path(q2.TEMPLATE).name).read_bytes()


def build(template=original, nonce="1234567890abcdef"):
    handoff = {"artifacts": {"source": {"file": "mock.zip", "templates": {q2.TEMPLATE: hashlib.sha256(template).hexdigest()}}}}
    with (patch.object(q2.inventory, "inspect_handoff", return_value={"handoffSha256": "a" * 64}),
          patch.object(q2.inventory, "read_pinned", return_value=json.dumps(handoff).encode()),
          patch.object(q2.inventory, "artifact", return_value=b"mock"),
          patch.object(q2.inventory, "inspect_archive", return_value={q2.TEMPLATE: template})):
        return q2.packet(Path("fixture/handoff.json"), "a" * 64, nonce)


class PacketTests(unittest.TestCase):
    def test_packet_has_only_two_resources_and_no_direct_object_permission(self):
        p = build()
        self.assertEqual(p["changeSetDraft"]["TemplateBody"].encode(), original)
        self.assertEqual(p["changeSetDraft"]["Parameters"], [{"ParameterKey": "RunId", "ParameterValue": "q2"}])
        self.assertEqual([x["type"] for x in p["expectedResourceChanges"]], ["AWS::S3::Bucket", "AWS::S3::BucketPolicy"])
        for statement in p["serviceRole"]["inlinePolicyDraft"]["Statement"]:
            self.assertEqual(statement["Resource"], q2.BUCKET_ARN)
            for action in statement["Action"] if isinstance(statement["Action"], list) else [statement["Action"]]:
                self.assertNotIn("Object", action)
        self.assertFalse(p["awsCalled"])
        self.assertFalse(p["changeSetCreated"])

    def test_repinning_a_weakened_template_still_fails(self):
        for feature in ("public", "bucket", "tls", "transform"):
            data = json.loads(original)
            items = data["Resources"]
            if feature == "public":
                items["Artifacts"]["Properties"]["PublicAccessBlockConfiguration"]["BlockPublicPolicy"] = False
            elif feature == "bucket":
                items["Artifacts"]["Properties"]["BucketName"] = "production-bucket"
            elif feature == "tls":
                items["TransportPolicy"]["Properties"]["PolicyDocument"]["Statement"][0]["Effect"] = "Allow"
            else:
                data["Transform"] = "unreviewed-transform"
            with self.subTest(feature=feature), self.assertRaises(ValueError):
                build(json.dumps(data).encode())


if __name__ == "__main__":
    unittest.main()
