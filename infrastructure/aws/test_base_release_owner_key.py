from pathlib import Path
import unittest

from cfnlint.decode import decode


class BaseReleaseOwnerKeyTest(unittest.TestCase):
    def setUp(self):
        self.template, errors = decode(str(Path(__file__).with_name("base-release-owner-key.yaml")))
        self.assertFalse(errors)

    def test_only_one_retained_ed25519_key_and_an_alias_in_the_orio_account(self):
        resources = self.template["Resources"]
        self.assertEqual(set(resources), {"OwnerApprovalKey", "OwnerApprovalAlias"})
        self.assertEqual(self.template["Conditions"]["Target"], {"Fn::And": [
            {"Fn::Equals": [{"Ref": "AWS::AccountId"}, "720232346199"]},
            {"Fn::Equals": [{"Ref": "AWS::Region"}, "us-east-1"]},
        ]})
        key, alias = resources["OwnerApprovalKey"], resources["OwnerApprovalAlias"]
        self.assertEqual(key["Condition"], "Target")
        self.assertEqual(alias["Condition"], "Target")
        self.assertEqual(key["Type"], "AWS::KMS::Key")
        self.assertEqual(key["DeletionPolicy"], "Retain")
        self.assertEqual(key["UpdateReplacePolicy"], "Retain")
        self.assertEqual(alias["Type"], "AWS::KMS::Alias")
        self.assertEqual(alias["Properties"]["TargetKeyId"], {"Ref": "OwnerApprovalKey"})
        props = key["Properties"]
        self.assertEqual(props["KeySpec"], "ECC_NIST_EDWARDS25519")
        self.assertEqual(props["KeyUsage"], "SIGN_VERIFY")
        self.assertEqual(props["Origin"], "AWS_KMS")
        self.assertFalse(props["MultiRegion"])
        self.assertTrue(props["Enabled"])
        self.assertFalse(props["BypassPolicyLockoutSafetyCheck"])

    def test_public_metadata_access_has_no_signing_or_delegation(self):
        policy = self.template["Resources"]["OwnerApprovalKey"]["Properties"]["KeyPolicy"]
        admin, deny = policy["Statement"]
        root = "arn:aws:iam::720232346199:root"
        self.assertEqual(admin["Effect"], "Allow")
        self.assertEqual(admin["Principal"], {"AWS": root})
        self.assertEqual(admin["Condition"], {"ArnEquals": {"aws:PrincipalArn": root}})
        self.assertIn("kms:GetPublicKey", admin["Action"])
        self.assertFalse(any("*" in action for action in admin["Action"]))
        self.assertFalse(set(admin["Action"]) & set(deny["Action"]))
        self.assertEqual(deny, {
            "Sid": "DenyCryptographicUseAndGrantDelegation", "Effect": "Deny",
            "Principal": "*", "Action": ["kms:Sign", "kms:Verify", "kms:CreateGrant"], "Resource": "*",
        })
