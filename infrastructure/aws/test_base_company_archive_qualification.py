import unittest
from pathlib import Path

from cfnlint import decode


TEMPLATE = Path(__file__).with_name("base-company-archive-qualification.yaml")
DOCUMENT, ERRORS = decode.decode(str(TEMPLATE))
OBJECT_DIRECTORY = "${ArchiveBucket.Arn}/protected/base/company-bundles/${ReservationDigest}/"
OBJECTS = [{"Fn::Sub": OBJECT_DIRECTORY + name} for name in ("draft.json", "signed.json")]
DEADLINE = {"aws:CurrentTime": {"Ref": "AccessDeadline"}}


class ArchiveQualification(unittest.TestCase):
    def test_foundation_has_no_roles_and_phases_are_account_and_region_bound(self):
        self.assertFalse(ERRORS)
        self.assertEqual(DOCUMENT["Parameters"]["AccessPhase"]["Default"], "foundation")
        resources = DOCUMENT["Resources"]
        self.assertEqual(set(resources), {
            "ArchiveKey", "ArchiveBucket", "ArchiveBucketPolicy", "FixtureWriter", "FixtureReader",
        })
        conditions = DOCUMENT["Conditions"]
        self.assertEqual(conditions["CorrectEnvironment"], {"Fn::And": [
            {"Fn::Equals": [{"Ref": "AWS::AccountId"}, "720232346199"]},
            {"Fn::Equals": [{"Ref": "AWS::Region"}, "us-east-1"]},
        ]})
        for phase, name, condition in [
            ("write", "FixtureWriter", "WriteArchive"),
            ("read", "FixtureReader", "ReadArchive"),
        ]:
            self.assertEqual(resources[name]["Condition"], condition)
            self.assertEqual(conditions[condition], {"Fn::And": [
                {"Condition": "CorrectEnvironment"}, {"Fn::Equals": [{"Ref": "AccessPhase"}, phase]},
            ]})
        rule = DOCUMENT["Rules"]["ExactReadVersions"]
        self.assertEqual(rule["RuleCondition"], {"Fn::Equals": [{"Ref": "AccessPhase"}, "read"]})
        guards = rule["Assertions"][0]["Assert"]["Fn::And"]
        for guard, parameter in zip(guards, ("DraftVersion", "SignedVersion"), strict=True):
            self.assertEqual(guard, {"Fn::Not": [{"Fn::Or": [
                {"Fn::Equals": [{"Ref": parameter}, "UNBOUND"]},
                {"Fn::Equals": [{"Ref": parameter}, "null"]},
            ]}]})

    def test_bucket_denies_insecure_and_nonconditional_writes_and_has_dedicated_key(self):
        resources = DOCUMENT["Resources"]
        bucket = resources["ArchiveBucket"]["Properties"]
        self.assertEqual(bucket["VersioningConfiguration"]["Status"], "Enabled")
        self.assertEqual(len(bucket["PublicAccessBlockConfiguration"]), 4)
        self.assertTrue(all(bucket["PublicAccessBlockConfiguration"].values()))
        self.assertEqual(bucket["OwnershipControls"], {"Rules": [{"ObjectOwnership": "BucketOwnerEnforced"}]})
        encryption = bucket["BucketEncryption"]["ServerSideEncryptionConfiguration"]
        self.assertEqual(encryption, [{
            "ServerSideEncryptionByDefault": {
                "SSEAlgorithm": "aws:kms", "KMSMasterKeyID": {"Fn::GetAtt": ["ArchiveKey", "Arn"]},
            },
            "BucketKeyEnabled": False,
        }])
        key = resources["ArchiveKey"]["Properties"]
        self.assertEqual((key["KeySpec"], key["KeyUsage"], key["PendingWindowInDays"]),
                         ("SYMMETRIC_DEFAULT", "ENCRYPT_DECRYPT", 7))
        statements = resources["ArchiveBucketPolicy"]["Properties"]["PolicyDocument"]["Statement"]
        self.assertTrue(all(row["Effect"] == "Deny" for row in statements))
        self.assertEqual({row["Sid"]: row["Condition"] for row in statements}, {
            "DenyInsecureTransport": {"Bool": {"aws:SecureTransport": "false"}},
            "DenyWrongEncryption": {"StringNotEquals": {"s3:x-amz-server-side-encryption": "aws:kms"}},
            "DenyWrongKey": {"StringNotEquals": {
                "s3:x-amz-server-side-encryption-aws-kms-key-id": {"Fn::GetAtt": ["ArchiveKey", "Arn"]},
            }},
            "DenyUnconditionalWrite": {"StringNotEquals": {"s3:if-none-match": "*"}},
        })

    def test_roles_allow_only_exact_archive_operations_until_the_deadline(self):
        resources = DOCUMENT["Resources"]
        privileges = {}
        for role, principal in [("FixtureWriter", "StagingPrincipalArn"), ("FixtureReader", "ReaderPrincipalArn")]:
            props = resources[role]["Properties"]
            self.assertEqual(props["AssumeRolePolicyDocument"]["Statement"], [{
                "Effect": "Allow", "Principal": {"AWS": {"Ref": principal}}, "Action": "sts:AssumeRole",
                "Condition": {"DateLessThan": DEADLINE},
            }])
            statements = props["Policies"][0]["PolicyDocument"]["Statement"]
            for statement in statements:
                self.assertEqual(statement["Condition"]["DateLessThan"], DEADLINE)
                self.assertEqual(statement["Effect"], "Allow")
            privileges[role] = statements
        write_object, write_key = privileges["FixtureWriter"]
        self.assertEqual((write_object["Action"], write_object["Resource"]), ("s3:PutObject", OBJECTS))
        read_draft, read_signed, read_key = privileges["FixtureReader"]
        for row, target, parameter in zip((read_draft, read_signed), OBJECTS, ("DraftVersion", "SignedVersion"), strict=True):
            self.assertEqual((row["Action"], row["Resource"]), ("s3:GetObjectVersion", target))
            self.assertEqual(row["Condition"]["StringEquals"], {"s3:VersionId": {"Ref": parameter}})
        self.assertEqual(write_key["Action"], "kms:GenerateDataKey")
        self.assertEqual(read_key["Action"], ["kms:Decrypt", "kms:GenerateDataKey"])
        for row in (write_key, read_key):
            self.assertEqual(row["Resource"], {"Fn::GetAtt": ["ArchiveKey", "Arn"]})
            self.assertEqual(row["Condition"]["StringEquals"], {
                "kms:ViaService": "s3.us-east-1.amazonaws.com",
                "kms:EncryptionContext:aws:s3:arn": OBJECTS,
            })


if __name__ == "__main__":
    unittest.main()
