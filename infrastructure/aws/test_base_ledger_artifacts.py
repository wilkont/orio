from pathlib import Path
import re
import unittest

from cfnlint.decode import decode


class BaseLedgerArtifactStorageTest(unittest.TestCase):
    def test_private_bucket_can_supply_both_paused_deployments(self):
        directory = Path(__file__).parent
        template, errors = decode(str(directory / "base-ledger-artifacts.yaml"))
        self.assertFalse(errors)
        self.assertEqual(template["Conditions"]["Target"], {"Fn::And": [
            {"Fn::Equals": [{"Ref": "AWS::AccountId"}, "720232346199"]},
            {"Fn::Equals": [{"Ref": "AWS::Region"}, "us-east-1"]},
        ]})
        resources = template["Resources"]
        self.assertEqual(set(resources), {"Artifacts", "TransportPolicy"})
        for resource in resources.values():
            self.assertEqual(resource["Condition"], "Target")
            self.assertEqual(resource["DeletionPolicy"], "RetainExceptOnCreate")
            self.assertEqual(resource["UpdateReplacePolicy"], "Retain")
        bucket = resources["Artifacts"]["Properties"]
        self.assertEqual(bucket["OwnershipControls"], {"Rules": [{"ObjectOwnership": "BucketOwnerEnforced"}]})
        self.assertEqual(bucket["PublicAccessBlockConfiguration"], dict.fromkeys((
            "BlockPublicAcls", "BlockPublicPolicy", "IgnorePublicAcls", "RestrictPublicBuckets",
        ), True))
        self.assertEqual(bucket["BucketEncryption"], {"ServerSideEncryptionConfiguration": [
            {"ServerSideEncryptionByDefault": {"SSEAlgorithm": "AES256"}},
        ]})
        self.assertEqual(bucket["VersioningConfiguration"], {"Status": "Enabled"})
        self.assertNotIn("LifecycleConfiguration", bucket)
        policy = resources["TransportPolicy"]["Properties"]
        self.assertEqual(policy["Bucket"], {"Ref": "Artifacts"})
        self.assertEqual(policy["PolicyDocument"]["Statement"], [{
            "Sid": "RequireTLS", "Effect": "Deny", "Principal": "*", "Action": "s3:*",
            "Resource": [{"Fn::GetAtt": ["Artifacts", "Arn"]}, {"Fn::Sub": "${Artifacts.Arn}/*"}],
            "Condition": {"Bool": {"aws:SecureTransport": "false"}},
        }])
        self.assertEqual(template["Outputs"]["CodeBucket"], {"Condition": "Target", "Value": {"Ref": "Artifacts"}})
        for filename, prefix in (("base-ledger-install-worker.json", "base-ledger-install"),
                                 ("base-ledger-writer.json", "base-ledger-writer")):
            deployment, errors = decode(str(directory / filename))
            self.assertFalse(errors)
            self.assertIsNotNone(re.fullmatch(deployment["Parameters"]["ArtifactBucket"]["AllowedPattern"], bucket["BucketName"]))
            [function] = (r["Properties"] for r in deployment["Resources"].values() if r["Type"] == "AWS::Lambda::Function")
            self.assertEqual(function["ReservedConcurrentExecutions"], 0)
            self.assertEqual(function["Code"], {
                "S3Bucket": {"Ref": "ArtifactBucket"}, "S3ObjectVersion": {"Ref": "ArtifactVersion"},
                "S3Key": {"Fn::Sub": prefix + "/${ArtifactSha256}.zip"},
            })
