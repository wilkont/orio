import importlib.util
import json
from pathlib import Path
import unittest


spec = importlib.util.spec_from_file_location("maintenance", Path(__file__).with_name("verify-q2-maintenance-target.py"))
maintenance = importlib.util.module_from_spec(spec)
spec.loader.exec_module(maintenance)


class MaintenanceTest(unittest.TestCase):
    stack = "arn:aws:cloudformation:us-east-1:720232346199:stack/orio-autonomous-qualification-q2-foundation/12345678-aaaa-bbbb-cccc-123456789012"

    def fixture(self):
        out = {
            "Vpc": "vpc-0123456789abcdef0", "PrivateComputeSubnet": "subnet-0123456789abcdef0",
            "MaintenanceGroup": "sg-0123456789abcdef0", "WorkerGroup": "sg-0123456789abcdef1",
            "DatabaseIdentifier": maintenance.DB, "DatabaseResourceId": "db-EXACT",
            "DatabaseHost": maintenance.DB + ".fixture.us-east-1.rds.amazonaws.com",
        }
        physical = {"Network": out["Vpc"], "Compute": out["PrivateComputeSubnet"],
                    "WorkerSecurity": out["WorkerGroup"], "MaintenanceSecurity": out["MaintenanceGroup"],
                    "Database": maintenance.DB, "Nat": "nat-0123456789abcdef0", "NatAddress": "192.0.2.5"}
        template = json.loads(maintenance.TEMPLATE.read_text(encoding="utf-8"))["Resources"]
        rows = [{"LogicalResourceId": key, "PhysicalResourceId": physical.get(key, key),
                 "ResourceType": value["Type"], "ResourceStatus": "CREATE_COMPLETE"} for key, value in template.items()]
        db = {
            "DBInstanceArn": f"arn:aws:rds:us-east-1:{maintenance.ACCOUNT}:db:{maintenance.DB}",
            "DbiResourceId": out["DatabaseResourceId"], "DBInstanceStatus": "available",
            "Engine": "postgres", "EngineVersion": "17.4", "DBInstanceClass": "db.t4g.micro",
            "StorageType": "gp3", "AllocatedStorage": 20, "MultiAZ": False, "StorageEncrypted": True,
            "PubliclyAccessible": False, "IAMDatabaseAuthenticationEnabled": True,
            "MasterUsername": "orio_qualification_admin", "Endpoint": {"Address": out["DatabaseHost"], "Port": 5432},
            "DBSubnetGroup": {"VpcId": out["Vpc"], "DBSubnetGroupName": "DatabaseSubnets"},
            "VpcSecurityGroups": [{"VpcSecurityGroupId": "DatabaseSecurity", "Status": "active"}],
            "DBParameterGroups": [{"DBParameterGroupName": "DatabaseParameters", "ParameterApplyStatus": "in-sync"}],
            "MasterUserSecret": {"SecretStatus": "active",
                                 "SecretArn": f"arn:aws:secretsmanager:us-east-1:{maintenance.ACCOUNT}:secret:rds!db-example"},
        }
        evidence = {
            "get-caller-identity": {"Account": maintenance.ACCOUNT},
            "describe-stacks": {"Stacks": [{"StackId": self.stack, "StackStatus": "CREATE_COMPLETE",
                                          "Outputs": [{"OutputKey": k, "OutputValue": v} for k, v in out.items()]}]},
            "list-stack-resources": {"StackResourceSummaries": rows},
            "describe-db-instances": {"DBInstances": [db]},
            "describe-db-parameters": {"Parameters": [{"ParameterValue": "1", "ParameterName": "rds.force_ssl"}]},
        }
        return db, evidence

    def run_evidence(self, evidence, stack=None):
        return maintenance.preflight(stack or self.stack, lambda _service, operation, *_args: evidence[operation])

    def test_binds_new_stack_database_and_public_ip_without_reading_a_secret(self):
        _, evidence = self.fixture()
        result = self.run_evidence(evidence)
        self.assertEqual(result["closureInventory"]["stackArn"], self.stack)
        self.assertEqual(result["closureInventory"]["eip"], "192.0.2.5")
        self.assertFalse(result["secretValueRead"])

    def test_rejects_stale_stack_and_paginated_tls_evidence(self):
        _, evidence = self.fixture()
        with self.assertRaisesRegex(ValueError, "has not completed"):
            self.run_evidence(evidence, self.stack[:-1] + "a")
        evidence["describe-db-parameters"]["Marker"] = "more"
        with self.assertRaisesRegex(ValueError, "TLS not proven"):
            self.run_evidence(evidence)

    def test_rejects_public_or_different_database_and_nonterminal_stack_resource(self):
        for change in ({"PubliclyAccessible": True}, {"DbiResourceId": "db-OTHER"},
                       {"IAMDatabaseAuthenticationEnabled": False}):
            db, evidence = self.fixture()
            db.update(change)
            with self.assertRaisesRegex(ValueError, "RDS identity"):
                self.run_evidence(evidence)
        _, evidence = self.fixture()
        evidence["list-stack-resources"]["StackResourceSummaries"][0]["ResourceStatus"] = "CREATE_IN_PROGRESS"
        with self.assertRaisesRegex(ValueError, "nonterminal resource"):
            self.run_evidence(evidence)
