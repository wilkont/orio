from hashlib import sha256
from pathlib import Path
import unittest

from cfnlint.decode import decode


def load(filename):
    template, errors = decode(str(Path(__file__).with_name(filename)))
    if errors:
        raise AssertionError(errors)
    return template


def resolve(value, phase):
    if isinstance(value, list):
        return [resolved for item in value if (resolved := resolve(item, phase)) is not None]
    if not isinstance(value, dict):
        return value
    if value == {"Ref": "AWS::NoValue"}:
        return None
    if "Fn::If" in value:
        condition, yes, no = value["Fn::If"]
        conditions = {"ArchiveAccess": phase != "paused", "SettlementAccess": phase == "settlement",
                      "ReadbackAccess": phase == "readback"}
        return resolve(yes if conditions[condition] else no, phase)
    return {key: resolve(item, phase) for key, item in value.items()}


class WalletAdmissionArchiveKeyTest(unittest.TestCase):
    def test_phase_controls_match_private_archive_and_runtime_identities(self):
        template = load("base-wallet-admission-archive-key.yaml")
        archive = load("base-wallet-admission-artifacts.yaml")["Resources"]["Archive"]["Properties"]
        roles = load("base-wallet-gas-runtime-roles.yaml")["Resources"]
        access = load("base-wallet-admission-access.yaml")["Resources"]
        key = template["Resources"]["ArchiveKey"]
        properties = key["Properties"]
        self.assertEqual(template["Parameters"]["AccessPhase"]["Default"], "paused")
        self.assertEqual((properties["KeySpec"], properties["KeyUsage"]), ("SYMMETRIC_DEFAULT", "ENCRYPT_DECRYPT"))
        self.assertTrue(properties["EnableKeyRotation"])
        self.assertEqual((key["DeletionPolicy"], key["UpdateReplacePolicy"]), ("Retain", "Retain"))
        statement = properties["KeyPolicy"]["Statement"]
        paused = {item["Sid"]: item for item in resolve(statement, "paused")}
        self.assertEqual([item["Sid"] for item in paused.values() if item["Effect"] == "Allow"],
                         ["AccountOwnerAdministration"])
        self.assertEqual(paused["DenyAllArchiveUseWhilePaused"]["Action"], ["kms:Decrypt", "kms:GenerateDataKey"])
        self.assertIn("kms:CreateGrant", paused["DenyDelegationAndDirectEncryption"]["Action"])
        self.assertEqual(paused["DenyUseOutsideRegionalS3"]["Condition"],
                         {"StringNotEqualsIfExists": {"kms:ViaService": "s3.us-east-1.amazonaws.com"}})

        prefix = f'arn:aws:s3:::{archive["BucketName"]}/proof/'
        canary = sha256(b'{"schemaVersion":1,"purpose":"ORIO_WALLET_GAS_ARCHIVE_READBACK"}\n').hexdigest()
        role_prefix = "arn:aws:iam::720232346199:role/"
        for phase, object_scope in (("readback", prefix + canary + ".json"), ("settlement", prefix + "*")):
            policies = {item["Sid"]: item for item in resolve(statement, phase)}
            reader = policies["AllowPrivateRuntimeToReadThroughS3"]
            retainer = policies["AllowProofRetainerToWriteThroughS3"]
            self.assertEqual(reader["Condition"]["ArnEquals"]["aws:PrincipalArn"], [
                role_prefix + roles[logical]["Properties"]["RoleName"] for logical in ("ApprovalIssuerRole", "StagerRole")
            ])
            self.assertEqual(retainer["Condition"]["ArnEquals"]["aws:PrincipalArn"],
                             role_prefix + access["ProofRetainer"]["Properties"]["RoleName"])
            self.assertEqual(retainer["Action"], "kms:GenerateDataKey")
            for policy in (reader, retainer):
                self.assertEqual(policy["Condition"]["StringEquals"], {"kms:ViaService": "s3.us-east-1.amazonaws.com"})
                self.assertEqual(policy["Condition"]["StringLike"], {"kms:EncryptionContext:aws:s3:arn": object_scope})
            self.assertEqual("AllowVersionScopedBinderToReadChecksumsThroughS3" in policies, phase == "settlement")
            recovery_sid = "AllowDedicatedCanaryVersionRecoveryThroughS3"
            self.assertEqual(recovery_sid in policies, phase == "readback")
            if phase == "readback":
                role = access["CanaryReader"]["Properties"]
                s3_read, kms_read = role["Policies"][0]["PolicyDocument"]["Statement"]
                self.assertEqual(s3_read["Resource"], object_scope)
                self.assertEqual(policies[recovery_sid]["Action"], kms_read["Action"])
                self.assertEqual(policies[recovery_sid]["Condition"], {
                    "ArnEquals": {"aws:PrincipalArn": role_prefix + role["RoleName"]},
                    "StringEquals": {"kms:ViaService": "s3.us-east-1.amazonaws.com",
                                     "kms:EncryptionContext:aws:s3:arn": object_scope},
                })

    def test_binder_checksum_read_is_version_scoped_and_has_no_archive_write(self):
        archive_key = load("base-wallet-admission-archive-key.yaml")["Resources"]["ArchiveKey"]["Properties"]
        binder = load("base-wallet-admission-access.yaml")["Resources"]["WalletBinder"]["Properties"]
        statements = binder["Policies"][0]["PolicyDocument"]["Statement"]
        s3 = [item for item in statements if item["Action"] == "s3:GetObjectVersion"]
        self.assertEqual(len(s3), 1)
        self.assertEqual(s3[0]["Condition"]["StringEquals"]["s3:VersionId"], {"Ref": "RetainedVersionId"})
        self.assertEqual([item["Action"] for item in statements if isinstance(item["Action"], str)
                          and item["Action"].startswith("s3:")], ["s3:GetObjectVersion"])
        identity_grant = next(item for item in statements if isinstance(item["Action"], list))
        key_grant = next(item for item in resolve(archive_key["KeyPolicy"]["Statement"], "settlement")
                         if item["Sid"] == "AllowVersionScopedBinderToReadChecksumsThroughS3")
        self.assertEqual(identity_grant["Action"], key_grant["Action"])
        self.assertEqual(key_grant["Action"], ["kms:Decrypt", "kms:GenerateDataKey"])
        self.assertEqual(identity_grant["Condition"]["StringEquals"]["kms:ViaService"], "s3.us-east-1.amazonaws.com")
        self.assertEqual(identity_grant["Condition"]["StringEquals"]["kms:EncryptionContext:aws:s3:arn"], s3[0]["Resource"])
