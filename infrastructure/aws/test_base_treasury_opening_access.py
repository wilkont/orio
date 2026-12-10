import json
from pathlib import Path
import unittest


TEMPLATE = Path(__file__).with_name("base-treasury-opening-access.json")
ACCOUNT = "720232346199"
REGION = "us-east-1"
INSTANCE = f"arn:aws:rds:{REGION}:{ACCOUNT}:db:orio-base-ledger-prod"
DB_USER_PREFIX = f"arn:aws:rds-db:{REGION}:{ACCOUNT}:dbuser:db-55IAG52KASAQVBJG27S3NAKUZM/"
EXPIRY = {"DateLessThan": {"aws:CurrentTime": {"Ref": "AccessExpiresAt"}}}


class TreasuryOpeningAccessTests(unittest.TestCase):
    def setUp(self):
        self.template = json.loads(TEMPLATE.read_bytes())

    def test_stack_has_only_the_two_roles_and_requires_a_window(self):
        self.assertEqual(set(self.template["Resources"]), {"TreasuryStager", "TreasuryPoster"})
        self.assertEqual(set(self.template["Parameters"]), {"AccessExpiresAt"})
        self.assertNotIn("Default", self.template["Parameters"]["AccessExpiresAt"])
        self.assertEqual(self.template["Conditions"], {"TargetAccountAndRegion": {"Fn::And": [
            {"Fn::Equals": [{"Ref": "AWS::AccountId"}, ACCOUNT]},
            {"Fn::Equals": [{"Ref": "AWS::Region"}, REGION]},
        ]}})

    def test_each_role_has_its_own_database_login_and_no_other_authority(self):
        for logical_name, role_name, login in (
            ("TreasuryStager", "orio-base-treasury-stager", "orio_base_treasury_stage_worker"),
            ("TreasuryPoster", "orio-base-treasury-poster", "orio_base_treasury_credit_worker"),
        ):
            with self.subTest(role=role_name):
                role = self.template["Resources"][logical_name]
                self.assertEqual(role["Type"], "AWS::IAM::Role")
                self.assertEqual(role["Condition"], "TargetAccountAndRegion")
                props = role["Properties"]
                self.assertEqual(set(props), {"RoleName", "MaxSessionDuration", "AssumeRolePolicyDocument", "Policies"})
                self.assertEqual(props["RoleName"], role_name)
                self.assertEqual(props["MaxSessionDuration"], 3600)
                self.assertEqual(props["AssumeRolePolicyDocument"]["Statement"], [{
                    "Effect": "Allow",
                    "Principal": {"AWS": f"arn:aws:iam::{ACCOUNT}:user/orio/orio-operator"},
                    "Action": "sts:AssumeRole",
                    "Condition": {"Bool": {"aws:MultiFactorAuthPresent": "true"}, **EXPIRY},
                }])
                self.assertEqual(len(props["Policies"]), 1)
                statements = props["Policies"][0]["PolicyDocument"]["Statement"]
                self.assertEqual(statements, [
                    {"Effect": "Allow", "Action": "rds:DescribeDBInstances", "Resource": INSTANCE, "Condition": EXPIRY},
                    {"Effect": "Allow", "Action": "rds-db:connect", "Resource": DB_USER_PREFIX + login, "Condition": EXPIRY},
                ])
