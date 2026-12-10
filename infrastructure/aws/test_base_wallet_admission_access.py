from pathlib import Path
import unittest

from cfnlint.decode import decode


class WalletAdmissionAccessTests(unittest.TestCase):
    def test_exact_role_separation_and_expiry(self):
        template, errors = decode(str(Path(__file__).with_name("base-wallet-admission-access.yaml")))
        self.assertFalse(errors)
        self.assertEqual(set(template["Resources"]), {"ProofRetainer", "WalletBinder", "DispatchQualifier", "CanaryReader"})
        proof = {"Fn::Sub": "arn:aws:s3:::orio-base-wallet-admission-720232346199-useast1/proof/${ProofSha256}.json"}
        cutoff = {"aws:CurrentTime": {"Ref": "AccessExpiresAt"}}
        for logical_name, phase, actions in (
            ("ProofRetainer", "Retain", {"s3:PutObject", "kms:GenerateDataKey"}),
            ("WalletBinder", "Bind", {"s3:GetObjectVersion", "kms:Decrypt", "kms:GenerateDataKey",
                                    "rds:DescribeDBInstances", "rds-db:connect"}),
            ("DispatchQualifier", "Dispatch", {"rds:DescribeDBInstances", "rds-db:connect"}),
            ("CanaryReader", "CanaryRead", {"s3:GetObject", "s3:GetObjectVersion", "kms:Decrypt", "kms:GenerateDataKey"}),
        ):
            with self.subTest(phase=phase):
                role = template["Resources"][logical_name]
                self.assertEqual(role["Type"], "AWS::IAM::Role")
                self.assertEqual(role["Condition"], phase)
                properties = role["Properties"]
                self.assertEqual(set(properties), {"RoleName", "MaxSessionDuration", "AssumeRolePolicyDocument", "Policies"})
                self.assertEqual(properties["MaxSessionDuration"], 3600)
                trust, = properties["AssumeRolePolicyDocument"]["Statement"]
                self.assertEqual(trust, {"Effect": "Allow", "Principal": {"AWS": "arn:aws:iam::720232346199:user/orio/orio-operator"},
                    "Action": "sts:AssumeRole", "Condition": {"Bool": {"aws:MultiFactorAuthPresent": "true"}, "DateLessThan": cutoff}})
                policy, = properties["Policies"]
                statements = policy["PolicyDocument"]["Statement"]
                granted_pairs = [(action, statement) for statement in statements
                                 for action in (statement["Action"] if isinstance(statement["Action"], list)
                                                else [statement["Action"]])]
                grants = dict(granted_pairs)
                self.assertEqual(len(granted_pairs), len(actions))
                self.assertEqual(set(grants), actions)
                for grant in grants.values():
                    self.assertEqual(grant["Effect"], "Allow")
                    self.assertEqual(grant["Condition"]["DateLessThan"], cutoff)
                if phase == "CanaryRead":
                    self.assertEqual(properties["RoleName"], "orio-base-wallet-canary-reader")
                    self.assertEqual(grants["s3:GetObject"], grants["s3:GetObjectVersion"])
                    self.assertEqual(grants["s3:GetObject"]["Condition"], {"DateLessThan": cutoff})
                    self.assertEqual(grants["kms:Decrypt"], grants["kms:GenerateDataKey"])
                    self.assertEqual(grants["kms:Decrypt"]["Resource"], {"Ref": "ArchiveKeyArn"})
                    self.assertEqual(grants["kms:Decrypt"]["Condition"]["StringEquals"], {
                        "kms:ViaService": "s3.us-east-1.amazonaws.com",
                        "kms:EncryptionContext:aws:s3:arn": grants["s3:GetObject"]["Resource"],
                    })
                    continue
                if phase == "Dispatch":
                    self.assertEqual(properties["RoleName"], "orio-base-wallet-dispatch-qualifier")
                    self.assertEqual(grants["rds:DescribeDBInstances"]["Resource"],
                                     "arn:aws:rds:us-east-1:720232346199:db:orio-base-ledger-prod")
                    self.assertEqual(grants["rds-db:connect"]["Resource"],
                                     "arn:aws:rds-db:us-east-1:720232346199:dbuser:db-55IAG52KASAQVBJG27S3NAKUZM/orio_base_wallet_dispatch_worker")
                    continue
                s3_action, kms_action = (("s3:PutObject", "kms:GenerateDataKey") if phase == "Retain"
                                         else ("s3:GetObjectVersion", "kms:Decrypt"))
                self.assertEqual(grants[s3_action]["Resource"], proof)
                self.assertEqual(grants[kms_action]["Resource"], {"Ref": "ArchiveKeyArn"})
                self.assertEqual(grants[kms_action]["Condition"]["StringEquals"], {
                    "kms:ViaService": "s3.us-east-1.amazonaws.com", "kms:EncryptionContext:aws:s3:arn": proof})
                if phase == "Bind":
                    self.assertEqual(grants["kms:GenerateDataKey"], grants[kms_action])
                if phase == "Retain":
                    self.assertEqual(grants[s3_action]["Condition"]["StringEquals"]["s3:if-none-match"], "*")
                else:
                    self.assertEqual(grants[s3_action]["Condition"]["StringEquals"], {"s3:VersionId": {"Ref": "RetainedVersionId"}})
                    self.assertEqual(grants["rds:DescribeDBInstances"]["Resource"],
                                     "arn:aws:rds:us-east-1:720232346199:db:orio-base-ledger-prod")
                    self.assertEqual(grants["rds-db:connect"]["Resource"],
                                     "arn:aws:rds-db:us-east-1:720232346199:dbuser:db-55IAG52KASAQVBJG27S3NAKUZM/orio_base_wallet_admission_worker")
