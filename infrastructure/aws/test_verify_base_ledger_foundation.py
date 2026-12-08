import importlib.util
from hashlib import sha256
import json
from pathlib import Path
import unittest


SPEC = importlib.util.spec_from_file_location("foundation", Path(__file__).with_name("verify-base-ledger-foundation.py"))
FOUNDATION = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(FOUNDATION)
ACCOUNT = FOUNDATION.ACCOUNT
STACK = f"arn:aws:cloudformation:us-east-1:{ACCOUNT}:stack/{FOUNDATION.STACK}/a30d8b27-925e-41de-92be-8dbffd21c891"
DATABASE = FOUNDATION.DATABASE
VPC = "vpc-123456789abcdef01"
RUN_ID = "9b15c1864bef"
SNAPSHOT_ID = f"orio-base-ledger-checkpoint-{RUN_ID}"
SNAPSHOT = f"arn:aws:rds:us-east-1:{ACCOUNT}:snapshot:{SNAPSHOT_ID}"
ENCRYPTION_KEY = f"arn:aws:kms:us-east-1:{ACCOUNT}:key/8194e947-9edc-4b8a-ba26-cf3d7d505f04"
CHANGE_SET = f"arn:aws:cloudformation:us-east-1:{ACCOUNT}:changeSet/orio-ledger-review/4c800e95-c96a-4d27-a179-826c226786da"
TEMPLATE = Path(__file__).with_name("base-ledger-production-foundation.yaml").read_bytes()


def preview_fixture():
    resource_types = {row["LogicalResourceId"]: row["ResourceType"] for row in
                      aws_fixture()[("cloudformation", "list-stack-resources")]["StackResourceSummaries"]}
    return {
        ("sts", "get-caller-identity"): {"Account": ACCOUNT},
        ("cloudformation", "describe-stacks"): {"Stacks": [{"StackId": STACK, "StackName": FOUNDATION.STACK,
                                                             "StackStatus": "REVIEW_IN_PROGRESS"}]},
        ("cloudformation", "describe-change-set"): {
            "ChangeSetId": CHANGE_SET, "StackId": STACK, "StackName": FOUNDATION.STACK,
            "Status": "CREATE_COMPLETE", "ExecutionStatus": "AVAILABLE", "OnStackFailure": "ROLLBACK",
            "Parameters": [{"ParameterKey": "PostgresMinorVersion", "ParameterValue": "17.5"}],
            "Changes": [{"Type": "Resource", "ResourceChange": {"Action": "Add", "LogicalResourceId": name,
                                                                 "ResourceType": kind}} for name, kind in resource_types.items()],
        },
        ("cloudformation", "get-template"): {"TemplateBody": TEMPLATE.decode()},
        ("rds", "describe-orderable-db-instance-options"): {"OrderableDBInstanceOptions": [
            {"Engine": "postgres", "EngineVersion": "17.5", "DBInstanceClass": "db.t4g.medium", "StorageType": "gp3",
             "Vpc": True, "MultiAZCapable": True, "SupportsStorageEncryption": True, "SupportsIAMDatabaseAuthentication": True,
             "MinStorageSize": 20, "MaxStorageSize": 1000, "AvailabilityZones": [{"Name": "us-east-1a"}, {"Name": "us-east-1b"}]},
        ]},
    }


def aws_fixture():
    kinds = {"Network": "EC2::VPC", "DatabaseSecurity": "EC2::SecurityGroup", "Database": "RDS::DBInstance",
             "DatabaseSubnets": "RDS::DBSubnetGroup", "DatabaseParameters": "RDS::DBParameterGroup"}
    subnets = ["DataA", "DataB", "ComputeA", "ComputeB"]
    kinds.update({name: "EC2::Subnet" for name in subnets})
    kinds.update({name + "Routes": "EC2::SubnetRouteTableAssociation" for name in subnets})
    kinds.update(DataRoutes="EC2::RouteTable", ComputeRoutes="EC2::RouteTable")
    ids = {"Database": DATABASE, "Network": VPC}
    stack_resources = [dict(LogicalResourceId=name, PhysicalResourceId=ids.get(name, name),
                            ResourceType="AWS::" + kind, ResourceStatus="CREATE_COMPLETE") for name, kind in kinds.items()]
    local = [dict(DestinationCidrBlock="10.79.0.0/24", GatewayId="local", State="active")]
    associations = lambda names: [dict(SubnetId=name, Main=False, AssociationState={"State": "associated"}) for name in names]
    routes = [dict(VpcId=VPC, RouteTableId=name, Routes=local.copy(), Associations=connections)
              for name, connections in [("Default", [dict(Main=True)]), ("DataRoutes", associations(subnets[:2])),
                                        ("ComputeRoutes", associations(subnets[2:]))]]
    db = dict(DBInstanceArn=f"arn:aws:rds:us-east-1:{ACCOUNT}:db:{DATABASE}", DbiResourceId="db-EXACT123",
             DBName="orio_base_ledger", DBInstanceStatus="available", Engine="postgres", EngineVersion="17.5", KmsKeyId=ENCRYPTION_KEY,
              DBInstanceClass="db.t4g.medium", StorageType="gp3", AllocatedStorage=20, PubliclyAccessible=False,
              StorageEncrypted=True, MultiAZ=True, BackupRetentionPeriod=14, IAMDatabaseAuthenticationEnabled=True,
              MasterUsername="orio_base_admin", MasterUserSecret={"SecretStatus": "active", "SecretArn": "unreported"},
              Endpoint={"Address": f"{DATABASE}.example.us-east-1.rds.amazonaws.com", "Port": 5432},
              DBSubnetGroup={"VpcId": VPC, "DBSubnetGroupName": "DatabaseSubnets",
                             "Subnets": [{"SubnetIdentifier": name} for name in subnets[:2]]},
              VpcSecurityGroups=[{"VpcSecurityGroupId": "DatabaseSecurity", "Status": "active"}],
              DBParameterGroups=[{"DBParameterGroupName": "DatabaseParameters", "ParameterApplyStatus": "in-sync"}])
    return {
        ("sts", "get-caller-identity"): {"Account": ACCOUNT},
        ("cloudformation", "describe-stacks"): {"Stacks": [{"StackId": STACK, "StackStatus": "CREATE_COMPLETE"}]},
        ("cloudformation", "list-stack-resources"): {"StackResourceSummaries": stack_resources},
        ("ec2", "describe-subnets"): {"Subnets": [dict(VpcId=VPC, SubnetId=name, MapPublicIpOnLaunch=False,
                                                      AvailabilityZoneId="use1-az" + str(i % 2)) for i, name in enumerate(subnets)]},
        ("ec2", "describe-route-tables"): {"RouteTables": routes},
        ("ec2", "describe-security-groups"): {"SecurityGroups": [dict(GroupId="DatabaseSecurity", VpcId=VPC,
            IpPermissions=[], IpPermissionsEgress=[dict(IpProtocol="tcp", FromPort=5432, ToPort=5432,
                                                        IpRanges=[{"CidrIp": "10.79.0.0/26"}])])]},
        ("rds", "describe-db-instances"): {"DBInstances": [db]},
        ("rds", "describe-db-parameters"): {"Parameters": [dict(ParameterName="rds.force_ssl", ParameterValue="1", Source="system")]},
    }


def restore_fixture():
    return {**aws_fixture(),
            ("rds", "describe-db-snapshots"): {"DBSnapshots": [
                {"DBSnapshotArn": SNAPSHOT, "DBSnapshotIdentifier": SNAPSHOT_ID, "DBInstanceIdentifier": DATABASE,
                 "DbiResourceId": "db-EXACT123", "Status": "available", "SnapshotType": "manual", "Encrypted": True,
                 "KmsKeyId": ENCRYPTION_KEY, "VpcId": VPC, "Engine": "postgres", "EngineVersion": "17.5",
                 "AllocatedStorage": 20, "SnapshotDatabaseTime": "2026-12-07T19:30:00+00:00"}]},
            ("rds", "describe-db-snapshot-attributes"): {"DBSnapshotAttributesResult": {
                "DBSnapshotIdentifier": SNAPSHOT_ID, "DBSnapshotAttributes": [
                    {"AttributeName": "restore", "AttributeValues": []}]}},
            }


class BaseLedgerFoundationTest(unittest.TestCase):
    def test_restore_template_is_source_bound_closed_and_disposable(self):
        fixture = restore_fixture()

        def aws(service, operation, *args):
            if operation in ("describe-db-snapshots", "describe-db-snapshot-attributes"):
                self.assertEqual(args, ("--db-snapshot-identifier", SNAPSHOT_ID))
            return fixture.pop((service, operation))

        body, receipt = FOUNDATION.prepare_foundation_restore(STACK, SNAPSHOT, RUN_ID, aws)
        self.assertEqual(fixture, {})
        self.assertEqual(receipt["templateSha256"], sha256(body).hexdigest())
        self.assertFalse(receipt["deploymentExecuted"] or receipt["restoreTestPerformed"])
        resources = json.loads(body)["Resources"]
        self.assertEqual(set(resources), {"RestoreDatabase", "RestoreGroup"})
        self.assertEqual(resources["RestoreGroup"]["Properties"]["SecurityGroupIngress"], [])
        self.assertEqual(resources["RestoreDatabase"]["DeletionPolicy"], "Delete")
        db = resources["RestoreDatabase"]["Properties"]
        self.assertEqual(db["DBSnapshotIdentifier"], SNAPSHOT)
        self.assertEqual(db["DBInstanceIdentifier"], f"orio-base-ledger-restore-{RUN_ID}")
        self.assertEqual(db["VPCSecurityGroups"], [{"Fn::GetAtt": ["RestoreGroup", "GroupId"]}])
        self.assertFalse(db["PubliclyAccessible"] or db["EnableIAMDatabaseAuthentication"])
        self.assertTrue({"StorageEncrypted", "MasterUserPassword", "ManageMasterUserPassword", "MasterUsername", "KmsKeyId"}.isdisjoint(db))

    def test_restore_rejects_snapshot_drift_and_sharing(self):
        for name, value in [("DbiResourceId", "db-SUBSTITUTED"), ("KmsKeyId", "unverified"),
                            ("Encrypted", False), ("Status", "creating"), ("EngineVersion", "17.6")]:
            fixture = restore_fixture()
            fixture[("rds", "describe-db-snapshots")]["DBSnapshots"][0][name] = value
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, "differs from the verified source"):
                FOUNDATION.prepare_foundation_restore(STACK, SNAPSHOT, RUN_ID, lambda service, operation, *args: fixture[(service, operation)])
        fixture = restore_fixture()
        fixture[("rds", "describe-db-snapshot-attributes")]["DBSnapshotAttributesResult"]["DBSnapshotAttributes"][0]["AttributeValues"] = ["all"]
        with self.assertRaisesRegex(ValueError, "shared"):
            FOUNDATION.prepare_foundation_restore(STACK, SNAPSHOT, RUN_ID, lambda service, operation, *args: fixture[(service, operation)])
        with self.assertRaisesRegex(ValueError, "same-account"):
            FOUNDATION.prepare_foundation_restore(STACK, SNAPSHOT.replace(ACCOUNT, "123456789012"), RUN_ID,
                                                  lambda *_: self.fail("Unexpected AWS access"))

    def test_review_checks_original_template_and_exact_aws_scope(self):
        fixture = preview_fixture()

        def aws(service, operation, *args):
            if operation in ("describe-change-set", "get-template"):
                self.assertEqual(args[:4], ("--stack-name", STACK, "--change-set-name", CHANGE_SET))
                self.assertEqual(args[4:], ("--no-paginate",) if operation == "describe-change-set" else ("--template-stage", "Original"))
            return fixture.pop((service, operation))

        report = FOUNDATION.verify_foundation_change_set(STACK, CHANGE_SET, sha256(TEMPLATE).hexdigest(), "17.5", aws)
        self.assertEqual(fixture, {})
        self.assertEqual(report["resourceCount"], 15)
        self.assertEqual(report["changeSetArn"], CHANGE_SET)
        self.assertFalse(report["deploymentExecuted"] or report["financialExecutionEnabled"])

    def test_review_rejects_unexpected_plans_and_rds_drift(self):
        mutations = {
            "different_stack": lambda f: f[("cloudformation", "describe-stacks")]["Stacks"][0].update(StackStatus="CREATE_COMPLETE"),
            "executed": lambda f: f[("cloudformation", "describe-change-set")].update(ExecutionStatus="EXECUTE_COMPLETE"),
            "paginated": lambda f: f[("cloudformation", "describe-change-set")].update(NextToken="more"),
            "replacement": lambda f: f[("cloudformation", "describe-change-set")]["Changes"][0]["ResourceChange"].update(Action="Modify"),
            "duplicate": lambda f: f[("cloudformation", "describe-change-set")]["Changes"].append(
                f[("cloudformation", "describe-change-set")]["Changes"][0]),
            "different_parameter": lambda f: f[("cloudformation", "describe-change-set")]["Parameters"][0].update(ParameterValue="17.6"),
            "changed_template": lambda f: f[("cloudformation", "get-template")].update(TemplateBody=TEMPLATE.decode() + "\n"),
            "rds_no_multi_az": lambda f: f[("rds", "describe-orderable-db-instance-options")]["OrderableDBInstanceOptions"][0].update(MultiAZCapable=False),
        }
        for name, mutate in mutations.items():
            fixture = preview_fixture()
            mutate(fixture)
            with self.subTest(name=name), self.assertRaises(ValueError):
                FOUNDATION.verify_foundation_change_set(STACK, CHANGE_SET, sha256(TEMPLATE).hexdigest(), "17.5",
                                                        lambda service, operation, *args: fixture[(service, operation)])

    def test_readback_covers_only_paused_foundation(self):
        fixture = aws_fixture()
        report = FOUNDATION.verify_foundation(STACK, lambda service, operation, *args: fixture.pop((service, operation)))
        self.assertEqual(fixture, {})
        self.assertTrue(report["tlsRequired"] and report["closedIngress"] and report["localRoutesOnly"])
        self.assertFalse(report["financialExecutionEnabled"] or report["restoreTestPerformed"] or report["ledgerSchemaVerified"])
        self.assertNotIn("unreported", str(report))

    def test_rejects_added_route_ingress_public_db_and_disabled_tls(self):
        for condition in ("route", "ingress", "database", "tls"):
            fixture = aws_fixture()
            if condition == "route":
                fixture[("ec2", "describe-route-tables")]["RouteTables"][2]["Routes"].append({"GatewayId": "igw-unsafe"})
            if condition == "ingress":
                fixture[("ec2", "describe-security-groups")]["SecurityGroups"][0]["IpPermissions"].append({"IpProtocol": "-1"})
            if condition == "database":
                fixture[("rds", "describe-db-instances")]["DBInstances"][0]["PubliclyAccessible"] = True
            if condition == "tls":
                fixture[("rds", "describe-db-parameters")]["Parameters"][0]["ParameterValue"] = "0"
            with self.subTest(condition=condition), self.assertRaises(ValueError):
                FOUNDATION.verify_foundation(STACK, lambda service, operation, *args: fixture[(service, operation)])

    def test_wrong_stack_fails_before_aws_access(self):
        with self.assertRaises(ValueError):
            FOUNDATION.verify_foundation(STACK.replace(FOUNDATION.STACK, "orio-q2"), lambda *_: self.fail("Unexpected AWS access"))


if __name__ == "__main__":
    unittest.main()
