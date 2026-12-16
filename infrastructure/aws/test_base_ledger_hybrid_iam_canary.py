from pathlib import Path
import unittest

from cfnlint.decode import decode


class BaseLedgerHybridIamCanaryTest(unittest.TestCase):
    def test_paused_canary_has_one_scoped_login_and_creates_no_database_ingress(self):
        template, errors = decode(str(Path(__file__).with_name("base-ledger-hybrid-iam-canary.yaml")))
        self.assertFalse(errors)
        resources = template["Resources"]
        self.assertEqual(set(resources), {"Logs", "ProbeNetwork", "ProbeRole", "Probe", "Version"})
        self.assertTrue(all(r["Condition"] == "Target" for r in resources.values()))
        self.assertEqual(resources["Probe"]["Properties"]["ReservedConcurrentExecutions"], 0)
        self.assertEqual(resources["Probe"]["Properties"]["Code"]["S3ObjectVersion"], {"Ref": "CodeVersion"})
        self.assertEqual(resources["Version"]["Properties"]["CodeSha256"], {"Ref": "CodeSha256"})
        self.assertEqual(resources["ProbeNetwork"]["Properties"]["SecurityGroupEgress"], [{
            "IpProtocol": "tcp", "FromPort": 5432, "ToPort": 5432,
            "DestinationSecurityGroupId": {"Ref": "CloneSecurityGroup"},
        }])
        statements = resources["ProbeRole"]["Properties"]["Policies"][0]["PolicyDocument"]["Statement"]
        login, = [s for s in statements if s["Action"] == "rds-db:connect"]
        self.assertEqual(login["Resource"], {"Fn::Sub":
            "arn:aws:rds-db:us-east-1:720232346199:dbuser:" + chr(36) + "{CloneResourceId}/orio_base_pq_iam_probe"})
        deny = [s for s in statements if s["Effect"] == "Deny"]
        self.assertTrue(any({"secretsmanager:*", "kms:Sign", "rds:*", "lambda:InvokeFunction"} <= set(s["Action"])
                            for s in deny))
        rule, = template["Rules"]["RejectProductionDatabase"]["Assertions"]
        self.assertEqual(rule["Assert"], {"Fn::Not": [{"Fn::Equals": [
            {"Ref": "CloneResourceId"}, "db-55IAG52KASAQVBJG27S3NAKUZM"]}]})
