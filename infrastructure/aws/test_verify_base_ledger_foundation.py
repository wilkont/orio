import importlib.util
from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path
import subprocess
import unittest
from unittest.mock import patch

from cfnlint.decode import decode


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
CLONE = f"orio-base-ledger-restore-{RUN_ID}"
RESTORE_STACK = f"arn:aws:cloudformation:us-east-1:{ACCOUNT}:stack/{CLONE}/a3e2c6e5-ec50-49b0-af1f-30e1a77be561"
RESTORE_GROUP = "sg-123456789abcdef01"
SOURCE_SECRET = f"arn:aws:secretsmanager:us-east-1:{ACCOUNT}:secret:rds!db-12345678-1234-1234-1234-123456789abc-AbC123"
CLONE_SECRET = f"arn:aws:secretsmanager:us-east-1:{ACCOUNT}:secret:rds!db-12345678-1234-1234-1234-123456789abd-DeF456"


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
              MasterUsername="orio_base_admin", MasterUserSecret={"SecretStatus": "active", "SecretArn": SOURCE_SECRET},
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


def restore_readback_fixture():
    source = restore_fixture()
    body, receipt = FOUNDATION.prepare_foundation_restore(STACK, SNAPSHOT, RUN_ID,
                                                          lambda service, operation, *_: source[(service, operation)])
    db = deepcopy(source[("rds", "describe-db-instances")]["DBInstances"][0])
    db.update(DBInstanceIdentifier=CLONE, DBInstanceArn=f"arn:aws:rds:us-east-1:{ACCOUNT}:db:{CLONE}",
              DbiResourceId="db-RESTORE123", PubliclyAccessible=False, IAMDatabaseAuthenticationEnabled=False, MultiAZ=False,
              DeletionProtection=False, BackupRetentionPeriod=0, Endpoint={"Address": f"{CLONE}.example.us-east-1.rds.amazonaws.com", "Port": 5432},
              VpcSecurityGroups=[{"VpcSecurityGroupId": RESTORE_GROUP, "Status": "active"}],
              MasterUserSecret={"SecretArn": "test-secret"})
    clone = {
        ("cloudformation", "describe-stacks", "--stack-name", RESTORE_STACK): {
            "Stacks": [{"StackId": RESTORE_STACK, "StackName": CLONE, "StackStatus": "CREATE_COMPLETE"}]},
        ("cloudformation", "get-template", "--stack-name", RESTORE_STACK, "--template-stage", "Original"): {
            "TemplateBody": body.decode()},
        ("cloudformation", "list-stack-resources", "--stack-name", RESTORE_STACK): {"StackResourceSummaries": [
            {"LogicalResourceId": logical, "ResourceType": kind, "PhysicalResourceId": physical, "ResourceStatus": "CREATE_COMPLETE"}
            for logical, kind, physical in (("RestoreDatabase", "AWS::RDS::DBInstance", CLONE), ("RestoreGroup", "AWS::EC2::SecurityGroup", RESTORE_GROUP))]},
        ("ec2", "describe-security-groups", "--group-ids", RESTORE_GROUP): {"SecurityGroups": [
            {"GroupId": RESTORE_GROUP, "VpcId": VPC, "OwnerId": ACCOUNT, "IpPermissions": [], "IpPermissionsEgress": [
                {"IpProtocol": "tcp", "FromPort": 1, "ToPort": 1, "IpRanges": [{"CidrIp": "127.0.0.1/32"}]}]}]},
        ("rds", "describe-db-instances", "--db-instance-identifier", CLONE): {"DBInstances": [db]},
    }
    return source, clone, db, receipt["templateSha256"]


def restore_teardown_fixture():
    source, clone, db, pin = restore_readback_fixture()

    def readback(service, operation, *args):
        key = (service, operation, *args)
        return clone[key] if key in clone else source[(service, operation)]

    receipt = FOUNDATION.verify_foundation_restore(STACK, RESTORE_STACK, SNAPSHOT, RUN_ID, pin, readback)
    body = json.dumps(receipt).encode()
    delete_stack = ("cloudformation", "describe-stacks", "--stack-name", RESTORE_STACK)
    delete_rows = ("cloudformation", "list-stack-resources", "--stack-name", RESTORE_STACK)
    clone[delete_stack]["Stacks"][0]["StackStatus"] = "DELETE_COMPLETE"
    for row in clone[delete_rows]["StackResourceSummaries"]:
        row["ResourceStatus"] = "DELETE_COMPLETE"
    fixture = {
        ("sts", "get-caller-identity"): {"Account": ACCOUNT}, delete_stack: clone[delete_stack], delete_rows: clone[delete_rows],
        ("rds", "describe-db-instances", "--db-instance-identifier", DATABASE): source[("rds", "describe-db-instances")],
    }
    for service, operation, selector, key in (
        ("rds", "describe-db-instances", f"Name=dbi-resource-id,Values={db['DbiResourceId']}", "DBInstances"),
        ("rds", "describe-db-instances", f"Name=db-instance-id,Values={CLONE}", "DBInstances"),
        ("rds", "describe-db-snapshots", f"Name=dbi-resource-id,Values={db['DbiResourceId']}", "DBSnapshots"),
        ("rds", "describe-db-snapshots", f"Name=db-snapshot-id,Values={SNAPSHOT_ID}", "DBSnapshots"),
        ("rds", "describe-db-instance-automated-backups", f"Name=dbi-resource-id,Values={db['DbiResourceId']}", "DBInstanceAutomatedBackups"),
        ("ec2", "describe-security-groups", f"Name=group-id,Values={RESTORE_GROUP}", "SecurityGroups"),
        ("ec2", "describe-network-interfaces", f"Name=group-id,Values={RESTORE_GROUP}", "NetworkInterfaces"),
    ):
        fixture[(service, operation, "--filters", selector, "--no-paginate")] = {key: []}
    audit = json.dumps({"status": "BASE_LEDGER_RESTORED_JOURNAL_MATCHED", "sourceResourceId": receipt["sourceResourceId"],
                        "cloneResourceId": receipt["cloneResourceId"], "metadataSha256": sha256(body).hexdigest(),
                        "checkpointArn": SNAPSHOT, "financialExecutionEnabled": False,
                        "sourceCredentialArnSha256": sha256(SOURCE_SECRET.encode()).hexdigest(),
                        "cloneManagedSecretArn": CLONE_SECRET}).encode()
    return body, audit, fixture


def inspect_teardown(body, audit, fixture, secret_error=b"(ResourceNotFoundException) when calling the DescribeSecret operation"):
    def aws(*args):
        if args == ("secretsmanager", "describe-secret", "--secret-id", CLONE_SECRET):
            if secret_error is None:
                return {"ARN": CLONE_SECRET, "DeletedDate": "future"}
            raise subprocess.CalledProcessError(254, "aws", stderr=secret_error)
        return fixture.pop(args)

    return FOUNDATION.verify_foundation_restore_teardown(STACK, body, sha256(body).hexdigest(), audit,
                                                          sha256(audit).hexdigest(), aws)


class BaseLedgerFoundationTest(unittest.TestCase):
    def test_empty_stack_policy_response_is_treated_as_no_policy(self):
        with patch.object(FOUNDATION.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, b"")):
            self.assertEqual(FOUNDATION.aws_read("cloudformation", "get-stack-policy"), {})
            with self.assertRaises(ValueError):
                FOUNDATION.aws_read("rds", "describe-db-instances")

    def test_hybrid_update_preserves_the_default_resource_and_matches_the_rehearsed_group(self):
        folder = Path(__file__).parent
        production, errors = decode(str(folder / "base-ledger-production-foundation.yaml"))
        self.assertFalse(errors)
        rehearsal, errors = decode(str(folder / "base-ledger-post-quantum-parameters.yaml"))
        self.assertFalse(errors)
        self.assertEqual(production["Parameters"]["HybridPostgresVersion"]["Default"], "disabled")
        self.assertEqual(production["Parameters"]["HybridPostgresVersion"]["AllowedValues"], ["disabled", "18.7"])
        resources = production["Resources"]
        self.assertEqual(resources["DatabaseParameters"]["Properties"]["Family"], "postgres17")
        hybrid = resources["DatabaseHybridParameters"]
        self.assertEqual(hybrid["Condition"], "DeployHybridPostgres")
        self.assertEqual(hybrid["Properties"]["Family"], "postgres18")
        rehearsal_group, = rehearsal["Resources"].values()
        self.assertEqual(hybrid["Properties"]["Parameters"], rehearsal_group["Properties"]["Parameters"])
        database = resources["Database"]
        self.assertEqual(database["UpdateReplacePolicy"], "Retain")
        self.assertEqual(database["Properties"]["DBInstanceIdentifier"], DATABASE)
        self.assertEqual(database["Properties"]["DBParameterGroupName"],
                         {"Fn::If": ["UseHybridPostgres", {"Ref": "DatabaseHybridParameters"},
                                      {"Ref": "DatabaseParameters"}]})
        self.assertEqual(database["Properties"]["AllowMajorVersionUpgrade"],
                         {"Fn::If": ["UseHybridPostgres", True, {"Ref": "AWS::NoValue"}]})

    def test_hybrid_upgrade_review_rejects_replacement_drift_and_pending_changes(self):
        fixture = aws_fixture()
        db = fixture[("rds", "describe-db-instances")]["DBInstances"][0]
        db.update(EngineVersion="17.12", PendingModifiedValues={})
        stack = fixture[("cloudformation", "describe-stacks")]["Stacks"][0]
        stack["Parameters"] = [{"ParameterKey": "PostgresMinorVersion", "ParameterValue": "17.5"}]
        plan = {"StackId": STACK, "StackName": FOUNDATION.STACK, "ChangeSetId": CHANGE_SET,
                "Status": "CREATE_COMPLETE", "ExecutionStatus": "AVAILABLE",
                "Parameters": [*stack["Parameters"], {"ParameterKey": "HybridPostgresVersion", "ParameterValue": "18.7"}],
                "Changes": [
                    {"Type": "Resource", "ResourceChange": {"LogicalResourceId": "Database", "Action": "Modify",
                                                           "ResourceType": "AWS::RDS::DBInstance",
                                                           "PhysicalResourceId": DATABASE, "Replacement": "False"}},
                    {"Type": "Resource", "ResourceChange": {"LogicalResourceId": "DatabaseHybridParameters",
                                                           "Action": "Add", "ResourceType": "AWS::RDS::DBParameterGroup"}},
                ]}
        fixture[("cloudformation", "describe-change-set")] = plan
        fixture[("cloudformation", "get-template")] = {"TemplateBody": TEMPLATE.decode()}
        fixture[("rds", "describe-db-engine-versions")] = {"DBEngineVersions": [
            {"EngineVersion": "17.12", "ValidUpgradeTarget": [{"EngineVersion": "18.7", "IsMajorVersionUpgrade": True}]}]}
        orderable = preview_fixture()[("rds", "describe-orderable-db-instance-options")]
        orderable["OrderableDBInstanceOptions"][0]["EngineVersion"] = "18.7"
        fixture[("rds", "describe-orderable-db-instance-options")] = orderable

        def verify():
            return FOUNDATION.verify_hybrid_upgrade_change_set(STACK, CHANGE_SET, sha256(TEMPLATE).hexdigest(),
                                                               "db-EXACT123", lambda s, o, *_: fixture[(s, o)])

        report = verify()
        self.assertFalse(report["databaseReplacement"])
        self.assertFalse(report["deploymentExecuted"])
        bad_cases = (
            (plan["Changes"][0]["ResourceChange"], "Replacement", "Conditional"),
            (plan["Changes"][1]["ResourceChange"], "Action", "Modify"),
            (plan["Parameters"][1], "ParameterValue", "18.6"),
            (db, "PendingModifiedValues", {"EngineVersion": "17.13"}),
            (plan, "ExecutionStatus", "EXECUTE_COMPLETE"),
        )
        for target, key, bad in bad_cases:
            with self.subTest(key=key, bad=bad):
                prior = target[key]
                target[key] = bad
                with self.assertRaises(ValueError):
                    verify()
                target[key] = prior

        change = plan["Changes"][0]["ResourceChange"]
        change["Replacement"] = "Conditional"
        change["Details"] = [{"Target": {"Name": name, "Attribute": "Properties", "RequiresRecreation": mode}}
                             for name, mode in (("EngineVersion", "Never"), ("AllowMajorVersionUpgrade", "Never"),
                                                ("DBParameterGroupName", "Conditionally"))]
        policy_key = ("cloudformation", "get-stack-policy")
        fixture[policy_key] = {}
        with self.assertRaisesRegex(ValueError, "requires a live stack policy"):
            verify()
        policy = json.loads(Path(__file__).with_name("base-ledger-production-stack-policy.json").read_bytes())
        policy["Statement"][0]["Action"].remove("Update:Delete")
        fixture[policy_key] = {"StackPolicyBody": json.dumps(policy)}
        with self.assertRaisesRegex(ValueError, "requires a live stack policy"):
            verify()
        policy["Statement"][0]["Action"].append("Update:Delete")
        fixture[policy_key] = {"StackPolicyBody": json.dumps(policy)}
        self.assertTrue(verify()["replacementBlockedByStackPolicy"])
        change["Details"][0]["Target"]["RequiresRecreation"] = "Always"
        with self.assertRaisesRegex(ValueError, "parameter group switch"):
            verify()

    def test_hybrid_foundation_and_restore_template_bind_exact_group(self):
        group = "orio-base-ledger-hybrid"
        fixture = restore_fixture()
        db = fixture[("rds", "describe-db-instances")]["DBInstances"][0]
        db["EngineVersion"] = "18.7"
        db["DBParameterGroups"][0]["DBParameterGroupName"] = group
        fixture[("rds", "describe-db-snapshots")]["DBSnapshots"][0]["EngineVersion"] = "18.7"
        fixture[("rds", "describe-db-parameter-groups", "--db-parameter-group-name", group)] = {
            "DBParameterGroups": [{"DBParameterGroupName": group, "DBParameterGroupFamily": "postgres18",
                                   "DBParameterGroupArn": f"arn:aws:rds:us-east-1:{ACCOUNT}:pg:{group}"}]}
        parameters = fixture.pop(("rds", "describe-db-parameters"))
        fixture[("rds", "describe-db-parameters", "--db-parameter-group-name", group)] = parameters
        parameters["Parameters"] += [
            dict(ParameterName="ssl_min_protocol_version", ParameterValue="TLSv1.3", Source="user"),
            dict(ParameterName="ssl_groups", ParameterValue="X25519MLKEM768", Source="user")]

        def readback(service, operation, *args):
            key = (service, operation, *args)
            return fixture[key] if key in fixture else fixture[(service, operation)]

        with self.assertRaises(ValueError):
            FOUNDATION.verify_foundation(STACK, readback)
        observe = lambda: FOUNDATION.verify_foundation(STACK, readback, hybrid_parameter_group=group)
        self.assertEqual(observe()["databaseTlsProfile"], "TLS1.3_X25519MLKEM768")
        body, receipt = FOUNDATION.prepare_foundation_restore(STACK, SNAPSHOT, RUN_ID, readback,
                                                               hybrid_parameter_group=group)
        self.assertEqual(receipt["databaseTlsProfile"], "TLS1.3_X25519MLKEM768")
        self.assertEqual(json.loads(body)["Resources"]["RestoreDatabase"]["Properties"]["DBParameterGroupName"], group)
        for setting, key, bad in (
                (db["DBParameterGroups"][0], "ParameterApplyStatus", "pending-reboot"),
                (db["DBParameterGroups"][0], "DBParameterGroupName", "another-group"),
                (parameters["Parameters"][1], "ParameterValue", "TLSv1.2"),
                (parameters["Parameters"][2], "ParameterValue", "X25519MLKEM768:X25519"),
                (parameters["Parameters"][2], "Source", "system")):
            with self.subTest(key=key, bad=bad):
                original = setting[key]
                setting[key] = bad
                with self.assertRaises(ValueError):
                    observe()
                setting[key] = original
    def test_teardown_checks_stack_and_physical_absence_and_source_availability(self):
        body, audit, fixture = restore_teardown_fixture()
        report = inspect_teardown(body, audit, fixture)
        self.assertEqual(fixture, {})
        self.assertTrue(report["checkpointDeleted"] and report["originalInstanceAvailable"])
        self.assertTrue(report["cloneCredentialRemoved"])
        self.assertEqual(report["restoreAuditSha256"], sha256(audit).hexdigest())
        self.assertFalse(report["financialExecutionEnabled"])
        self.assertEqual(report["restoreStackArn"], RESTORE_STACK)

    def test_teardown_rejects_each_leftover_partial_read_and_replaced_source(self):
        body, audit, shape = restore_teardown_fixture()
        for key, page in shape.items():
            if "--filters" not in key:
                continue
            for changed in ({next(iter(page)): ["present"]}, {**page, "Marker": "more"}):
                fixture = {**shape, key: changed}
                with self.subTest(key=key, changed=changed), self.assertRaisesRegex(ValueError, "may still exist"):
                    inspect_teardown(body, audit, fixture)
        _, _, fixture = restore_teardown_fixture()
        fixture[("rds", "describe-db-instances", "--db-instance-identifier", DATABASE)]["DBInstances"][0]["DbiResourceId"] = "db-REPLACEMENT"
        with self.assertRaisesRegex(ValueError, "Original private ledger"):
            inspect_teardown(body, audit, fixture)
        with self.assertRaisesRegex(ValueError, "independently pinned"):
            FOUNDATION.verify_foundation_restore_teardown(STACK, body + b"\n", sha256(body).hexdigest(), audit, sha256(audit).hexdigest(),
                                                          lambda *_: self.fail("Unexpected AWS access"))

    def test_teardown_rejects_pending_deletion_permission_denial_and_source_credential_reuse(self):
        for error, message in [(None, "pending deletion"), (b"(AccessDeniedException) when calling the DescribeSecret operation", "did not confirm")]:
            body, audit, fixture = restore_teardown_fixture()
            with self.subTest(error=error), self.assertRaisesRegex(ValueError, message):
                inspect_teardown(body, audit, fixture, error)
        body, audit, fixture = restore_teardown_fixture()
        reused = json.dumps({**json.loads(audit), "cloneManagedSecretArn": SOURCE_SECRET}).encode()
        with self.assertRaisesRegex(ValueError, "reused restore credential"):
            inspect_teardown(body, reused, fixture)

    def test_restore_readback_pins_exact_physical_clone_and_keeps_integrity_pending(self):
        source, clone, _, pin = restore_readback_fixture()

        def aws(service, operation, *args):
            key = (service, operation, *args)
            return clone.pop(key) if key in clone else source.pop((service, operation))

        result = FOUNDATION.verify_foundation_restore(STACK, RESTORE_STACK, SNAPSHOT, RUN_ID, pin, aws)
        self.assertEqual((source, clone), ({}, {}))
        self.assertEqual(result["cloneResourceId"], "db-RESTORE123")
        self.assertTrue(result["deploymentExecuted"] and result["closedIngress"] and result["tlsRequired"])
        self.assertFalse(result["ledgerIntegrityVerified"] or result["restoreTestPerformed"] or result["financialExecutionEnabled"])
        self.assertNotIn("test-secret", str(result))

    def test_restore_readback_rejects_drift_and_source_substitution(self):
        for field, value in [("DbiResourceId", "db-EXACT123"), ("PubliclyAccessible", True), ("StorageEncrypted", False),
                             ("KmsKeyId", "wrong"), ("IAMDatabaseAuthenticationEnabled", True),
                             ("DBParameterGroups", [{"DBParameterGroupName": "DatabaseParameters", "ParameterApplyStatus": "pending-reboot"}])]:
            source, clone, db, pin = restore_readback_fixture()
            db[field] = value

            def aws(service, operation, *args):
                key = (service, operation, *args)
                return clone[key] if key in clone else source[(service, operation)]

            with self.subTest(field=field), self.assertRaisesRegex(ValueError, "Restored instance identity"):
                FOUNDATION.verify_foundation_restore(STACK, RESTORE_STACK, SNAPSHOT, RUN_ID, pin, aws)
        source, clone, _, pin = restore_readback_fixture()
        key = ("cloudformation", "get-template", "--stack-name", RESTORE_STACK, "--template-stage", "Original")
        clone[key]["TemplateBody"] += "\n"
        with self.assertRaisesRegex(ValueError, "Deployed restore template differs"):
            FOUNDATION.verify_foundation_restore(STACK, RESTORE_STACK, SNAPSHOT, RUN_ID, pin,
                lambda service, operation, *args: clone.get((service, operation, *args)) or source[(service, operation)])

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
