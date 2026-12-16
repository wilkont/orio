"""Read only the paused Base ledger foundation's AWS metadata."""
import argparse
from datetime import datetime, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess


ACCOUNT = "720232346199"
REGION = "us-east-1"
DATABASE = "orio-base-ledger-prod"
STACK = "orio-base-ledger-production-foundation"
LIFECYCLE_COMPLETE = {"CREATE_COMPLETE", "UPDATE_COMPLETE"}
CF_PREFIX = f"arn:aws:cloudformation:{REGION}:{ACCOUNT}"
UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
RDS_SECRET_ARN = rf"arn:aws:secretsmanager:{REGION}:{ACCOUNT}:secret:rds!db-{UUID}-[A-Za-z0-9]{{6}}"
RESOURCE_TYPES = {
    "Network": "AWS::EC2::VPC", "DatabaseSecurity": "AWS::EC2::SecurityGroup",
    "DataRoutes": "AWS::EC2::RouteTable", "ComputeRoutes": "AWS::EC2::RouteTable",
    **{name: "AWS::EC2::Subnet" for name in ("DataA", "DataB", "ComputeA", "ComputeB")},
    **{name + "Routes": "AWS::EC2::SubnetRouteTableAssociation" for name in ("DataA", "DataB", "ComputeA", "ComputeB")},
    "Database": "AWS::RDS::DBInstance", "DatabaseSubnets": "AWS::RDS::DBSubnetGroup",
    "DatabaseParameters": "AWS::RDS::DBParameterGroup",
}


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def aws_read(service, operation, *args):
    result = subprocess.run(
        ["aws", service, operation, *args, "--region", REGION, "--output", "json", "--no-cli-pager"],
        capture_output=True, check=True, timeout=35,
        env={**os.environ, "AWS_IGNORE_CONFIGURED_ENDPOINT_URLS": "true"},
    )
    if (service, operation) == ("cloudformation", "get-stack-policy") and not result.stdout.strip():
        return {}
    return json.loads(result.stdout)


def require_orderable_ledger_engine(aws, postgres_version):
    choices = aws("rds", "describe-orderable-db-instance-options", "--engine", "postgres", "--engine-version", postgres_version,
                  "--db-instance-class", "db.t4g.medium", "--vpc")["OrderableDBInstanceOptions"]
    require(any(option["Engine"] == "postgres" and option["EngineVersion"] == postgres_version
                and option["DBInstanceClass"] == "db.t4g.medium" and option["StorageType"] == "gp3"
                and all(option[field] is True for field in ("Vpc", "MultiAZCapable", "SupportsStorageEncryption",
                                                            "SupportsIAMDatabaseAuthentication"))
                and option["MinStorageSize"] <= 20 <= option["MaxStorageSize"]
                and len({az["Name"] for az in option["AvailabilityZones"]}) >= 2 for option in choices),
            "Exact PostgreSQL minor version is not orderable with the reviewed RDS requirements")


def verify_foundation_change_set(stack_arn, change_set_arn, template_sha256, postgres_version, aws=aws_read):
    require(re.fullmatch(rf"{CF_PREFIX}:stack/{STACK}/{UUID}", stack_arn)
            and re.fullmatch(rf"{CF_PREFIX}:changeSet/[A-Za-z][A-Za-z0-9-]{{0,127}}/{UUID}", change_set_arn),
            "Expected the exact foundation stack and change-set ARNs")
    require(re.fullmatch(r"[a-f0-9]{64}", template_sha256) and re.fullmatch(r"17\.[0-9]+", postgres_version),
            "Expected independently reviewed template SHA-256 and PostgreSQL minor version")
    require(aws("sts", "get-caller-identity")["Account"] == ACCOUNT, "Unexpected AWS account")
    stacks = aws("cloudformation", "describe-stacks", "--stack-name", stack_arn)["Stacks"]
    require(len(stacks) == 1 and stacks[0]["StackId"] == stack_arn and stacks[0]["StackName"] == STACK
            and stacks[0]["StackStatus"] == "REVIEW_IN_PROGRESS" and not stacks[0].get("ParentId"),
            "Expected a new, unexecuted foundation stack")
    scope = ("--stack-name", stack_arn, "--change-set-name", change_set_arn)
    plan = aws("cloudformation", "describe-change-set", *scope, "--no-paginate")
    require(plan["StackId"] == stack_arn and plan["StackName"] == STACK and plan["ChangeSetId"] == change_set_arn
            and plan["Status"] == "CREATE_COMPLETE" and plan["ExecutionStatus"] == "AVAILABLE"
            and not any(plan.get(field) for field in ("NextToken", "IncludeNestedStacks", "ParentChangeSetId", "RootChangeSetId",
                                                      "Capabilities", "NotificationARNs", "ImportExistingResources", "DeploymentMode"))
            and plan.get("OnStackFailure", "ROLLBACK") == "ROLLBACK", "Change set is incomplete, executed or outside the approved scope")
    parameters = plan["Parameters"]
    expected = {"PostgresMinorVersion": postgres_version}
    if any(row["ParameterKey"] == "HybridPostgresVersion" for row in parameters):
        expected["HybridPostgresVersion"] = "disabled"
    require(len(parameters) == len(expected)
            and {row["ParameterKey"]: row["ParameterValue"] for row in parameters} == expected
            and all(not row.get("UsePreviousValue") and not row.get("ResolvedValue") for row in parameters),
            "Unexpected foundation parameter")
    resources = {}
    for change in plan["Changes"]:
        resource = change["ResourceChange"]
        name = resource["LogicalResourceId"]
        require(change["Type"] == "Resource" and resource["Action"] == "Add" and name not in resources
                and not resource.get("PhysicalResourceId") and resource.get("Replacement") in (None, "False"),
                "Change set contains a non-addition, a duplicate or a replacement")
        resources[name] = resource["ResourceType"]
    require(resources == RESOURCE_TYPES, "Change set resources differ from the approved foundation")
    body = aws("cloudformation", "get-template", *scope, "--template-stage", "Original")["TemplateBody"]
    require(isinstance(body, str) and sha256(body.encode("utf-8")).hexdigest() == template_sha256,
            "AWS original template does not match the approved bytes")
    require_orderable_ledger_engine(aws, postgres_version)
    return {"status": "PRIVATE_BASE_LEDGER_CHANGE_SET_VERIFIED", "observedAt": datetime.now(timezone.utc).isoformat(),
            "account": ACCOUNT, "region": REGION, "stackArn": stack_arn, "changeSetArn": change_set_arn,
            "templateSha256": template_sha256, "postgresVersion": postgres_version, "resourceCount": len(resources),
            "deploymentExecuted": False, "financialExecutionEnabled": False}


def verify_foundation(stack_arn, aws=aws_read, *, hybrid_parameter_group=None):
    if hybrid_parameter_group is not None:
        require(re.fullmatch(r"[a-z][a-z0-9-]{0,254}", hybrid_parameter_group)
                and not hybrid_parameter_group.endswith("-") and "--" not in hybrid_parameter_group,
                "Expected an exact PostgreSQL 18 parameter group name")
    require(re.fullmatch(rf"arn:aws:cloudformation:{REGION}:{ACCOUNT}:stack/{STACK}/[0-9a-f-]{{36}}", stack_arn),
            "Expected the exact production ledger foundation stack ARN")
    require(aws("sts", "get-caller-identity")["Account"] == ACCOUNT, "Unexpected AWS account")
    page = aws("cloudformation", "describe-stacks", "--stack-name", stack_arn)
    stacks = page["Stacks"]
    require(not page.get("NextToken") and len(stacks) == 1 and stacks[0]["StackId"] == stack_arn
            and stacks[0]["StackStatus"] in LIFECYCLE_COMPLETE, "Exact foundation stack is unavailable")
    rows = aws("cloudformation", "list-stack-resources", "--stack-name", stack_arn)["StackResourceSummaries"]
    resources = {item["LogicalResourceId"]: item for item in rows}
    expected_types = dict(RESOURCE_TYPES)
    if hybrid_parameter_group and "DatabaseHybridParameters" in resources:
        expected_types["DatabaseHybridParameters"] = "AWS::RDS::DBParameterGroup"
        require(resources["DatabaseHybridParameters"]["PhysicalResourceId"] == hybrid_parameter_group,
                "Hybrid TLS group differs from the production stack resource")
    require(len(rows) == len(resources) and resources.keys() == expected_types.keys()
            and all(resources[name]["ResourceType"] == kind and resources[name]["ResourceStatus"] in LIFECYCLE_COMPLETE
                    for name, kind in expected_types.items()), "Foundation has unexpected or incomplete resources")
    ids = {name: item["PhysicalResourceId"] for name, item in resources.items()}
    require(ids["Database"] == DATABASE, "Database identity differs from the production foundation")
    vpc = ids["Network"]
    require(re.fullmatch(r"vpc-(?:[0-9a-f]{8}|[0-9a-f]{17})", vpc), "Expected a physical foundation VPC ID")

    data_subnets = {ids["DataA"], ids["DataB"]}
    compute_subnets = {ids["ComputeA"], ids["ComputeB"]}
    expected_subnets = data_subnets | compute_subnets
    subnets = aws("ec2", "describe-subnets", "--filters", f"Name=vpc-id,Values={vpc}")["Subnets"]
    availability_zones = {s["SubnetId"]: s["AvailabilityZoneId"] for s in subnets}
    require(len(expected_subnets) == len(subnets) == 4 and set(availability_zones) == expected_subnets
            and all(s["VpcId"] == vpc and s["MapPublicIpOnLaunch"] is False and not s.get("AssignIpv6AddressOnCreation")
                    and not s.get("Ipv6CidrBlockAssociationSet") for s in subnets)
            and all(len({availability_zones[s] for s in group}) == 2 for group in (data_subnets, compute_subnets)),
            "Subnets are public or do not span the approved isolated topology")
    tables = aws("ec2", "describe-route-tables", "--filters", f"Name=vpc-id,Values={vpc}")["RouteTables"]
    allowed = {ids["DataRoutes"]: data_subnets, ids["ComputeRoutes"]: compute_subnets}
    require(len(tables) == 3 and set(allowed).issubset({t["RouteTableId"] for t in tables}), "Unexpected route tables")
    for table in tables:
        expected = allowed.get(table["RouteTableId"])
        associations = table["Associations"]
        routes = table["Routes"]
        require(table["VpcId"] == vpc and len(routes) == 1 and routes[0].get("GatewayId") == "local"
                and routes[0].get("DestinationCidrBlock") == "10.79.0.0/24" and routes[0].get("State") == "active",
                "Foundation subnet has a non-local or invalid route")
        if expected is None:
            require(len(associations) == 1 and associations[0].get("Main") is True
                    and not associations[0].get("SubnetId"), "Unexpected default route table association")
        else:
            require(len(associations) == len(expected) and {a.get("SubnetId") for a in associations} == expected
                    and all(a.get("Main") is False and a.get("AssociationState", {}).get("State") == "associated"
                            for a in associations), "Subnet route table bindings differ")
    groups = aws("ec2", "describe-security-groups", "--group-ids", ids["DatabaseSecurity"])["SecurityGroups"]
    require(len(groups) == 1 and groups[0]["GroupId"] == ids["DatabaseSecurity"] and groups[0]["VpcId"] == vpc
            and groups[0]["IpPermissions"] == [], "Database ingress is no longer closed")
    egress = groups[0]["IpPermissionsEgress"]
    require(len(egress) == 1 and egress[0]["IpProtocol"] == "tcp" and egress[0]["FromPort"] == egress[0]["ToPort"] == 5432
            and [r["CidrIp"] for r in egress[0]["IpRanges"]] == ["10.79.0.0/26"]
            and not any(egress[0].get(k) for k in ("Ipv6Ranges", "UserIdGroupPairs", "PrefixListIds")),
            "Database egress exceeds the data subnet scope")

    databases = aws("rds", "describe-db-instances", "--db-instance-identifier", DATABASE)["DBInstances"]
    require(len(databases) == 1, "Expected one production ledger instance")
    db = databases[0]
    endpoint, group = db["Endpoint"], db["DBSubnetGroup"]
    parameter_group = hybrid_parameter_group or ids["DatabaseParameters"]
    major = 18 if hybrid_parameter_group else 17
    require(db["DBInstanceArn"] == f"arn:aws:rds:{REGION}:{ACCOUNT}:db:{DATABASE}"
            and re.fullmatch(r"db-[A-Z0-9]{8,64}", db["DbiResourceId"])
            and db["DBName"] == "orio_base_ledger" and db["DBInstanceStatus"] == "available"
            and db["Engine"] == "postgres" and re.fullmatch(rf"{major}\.[0-9]+", db["EngineVersion"])
            and db["DBInstanceClass"] == "db.t4g.medium" and db["StorageType"] == "gp3" and db["AllocatedStorage"] == 20
            and db["PubliclyAccessible"] is False and db["StorageEncrypted"] is True and db["MultiAZ"] is True
            and db["BackupRetentionPeriod"] == 14 and db["IAMDatabaseAuthenticationEnabled"] is True
            and db["MasterUsername"] == "orio_base_admin" and db["MasterUserSecret"]["SecretStatus"] == "active"
            and re.fullmatch(r"orio-base-ledger-prod\.[a-z0-9]+\.us-east-1\.rds\.amazonaws\.com", endpoint["Address"])
            and endpoint["Port"] == 5432 and group["VpcId"] == vpc and group["DBSubnetGroupName"] == ids["DatabaseSubnets"]
            and len(group["Subnets"]) == 2 and {s["SubnetIdentifier"] for s in group["Subnets"]} == data_subnets
            and db["VpcSecurityGroups"] == [{"VpcSecurityGroupId": ids["DatabaseSecurity"], "Status": "active"}]
            and db["DBParameterGroups"] == [{"DBParameterGroupName": parameter_group, "ParameterApplyStatus": "in-sync"}],
            "Database identity, privacy, backup or admission settings differ")
    if hybrid_parameter_group:
        groups = aws("rds", "describe-db-parameter-groups", "--db-parameter-group-name",
                     parameter_group)["DBParameterGroups"]
        require(len(groups) == 1 and groups[0]["DBParameterGroupName"] == parameter_group
                and groups[0]["DBParameterGroupFamily"] == "postgres18"
                and groups[0]["DBParameterGroupArn"] == f"arn:aws:rds:{REGION}:{ACCOUNT}:pg:{parameter_group}",
                "PostgreSQL 18 parameter group identity did not verify")
    params = aws("rds", "describe-db-parameters", "--db-parameter-group-name", parameter_group)["Parameters"]
    ssl = [p for p in params if p["ParameterName"] == "rds.force_ssl"]
    require(len(ssl) == 1 and ssl[0]["ParameterValue"] == "1" and ssl[0]["Source"] in {"system", "user"},
            "Effective PostgreSQL TLS enforcement was not verified")
    hybrid_policy = {}
    if hybrid_parameter_group:
        for name, value in (("ssl_min_protocol_version", "TLSv1.3"), ("ssl_groups", "X25519MLKEM768")):
            settings = [p for p in params if p["ParameterName"] == name]
            require(len(settings) == 1 and settings[0]["ParameterValue"] == value and settings[0]["Source"] == "user",
                    f"Effective PostgreSQL 18 hybrid TLS setting did not verify: {name}")
        hybrid_policy = {"databaseTlsProfile": "TLS1.3_X25519MLKEM768"}
    return {
        "status": "PRIVATE_BASE_LEDGER_FOUNDATION_OBSERVED", "observedAt": datetime.now(timezone.utc).isoformat(),
        "stackArn": stack_arn, "account": ACCOUNT, "region": REGION, "databaseArn": db["DBInstanceArn"],
        "databaseHost": endpoint["Address"], "databaseResourceId": db["DbiResourceId"],
        "vpcId": vpc, "databaseGroupId": ids["DatabaseSecurity"],
        "databaseSubnetGroup": ids["DatabaseSubnets"], "databaseParameterGroup": parameter_group,
        "databaseDataSubnets": sorted(data_subnets),
        "databaseEngineVersion": db["EngineVersion"], "databaseEncryptionKeyArn": db.get("KmsKeyId"),
        "computeSubnets": [{"id": s["SubnetId"], "availabilityZoneId": s["AvailabilityZoneId"],
                            "availabilityZone": s.get("AvailabilityZone")} for s in sorted(subnets, key=lambda item: item["SubnetId"])
                           if s["SubnetId"] in compute_subnets],
        "closedIngress": True, "localRoutesOnly": True, "tlsRequired": True, "backupRetentionDays": 14,
        "latestRestorableTime": db.get("LatestRestorableTime"), "restoreTestPerformed": False,
        "ledgerSchemaVerified": False, "financialExecutionEnabled": False,
        **hybrid_policy,
    }


def verify_hybrid_upgrade_change_set(stack_arn, change_set_arn, template_sha256, resource_id, aws=aws_read):
    require(re.fullmatch(rf"{CF_PREFIX}:changeSet/[A-Za-z][A-Za-z0-9-]{{0,127}}/{UUID}", change_set_arn)
            and re.fullmatch(r"[a-f0-9]{64}", template_sha256) and re.fullmatch(r"db-[A-Z0-9]{8,64}", resource_id),
            "Expected exact upgrade review identifiers")
    source = verify_foundation(stack_arn, aws)
    require(source["databaseResourceId"] == resource_id and source["databaseEngineVersion"] == "17.12",
            "Source database differs from the rehearsed PostgreSQL 17.12 instance")
    db, = aws("rds", "describe-db-instances", "--db-instance-identifier", DATABASE)["DBInstances"]
    require(db["DbiResourceId"] == resource_id and db["EngineVersion"] == "17.12"
            and db["DBInstanceStatus"] == "available" and db["PendingModifiedValues"] == {},
            "Source database changed or has pending instance modifications")
    stack, = aws("cloudformation", "describe-stacks", "--stack-name", stack_arn)["Stacks"]
    current = {row["ParameterKey"]: row["ParameterValue"] for row in stack["Parameters"]}
    previous_version = current["PostgresMinorVersion"]
    require(stack["StackId"] == stack_arn and stack["StackStatus"] in LIFECYCLE_COMPLETE
            and re.fullmatch(r"17\.[0-9]+", previous_version) and current.get("HybridPostgresVersion", "disabled") == "disabled",
            "Source stack parameters differ from the expected PostgreSQL 17 foundation")
    scope = ("--stack-name", stack_arn, "--change-set-name", change_set_arn)
    plan = aws("cloudformation", "describe-change-set", *scope, "--no-paginate")
    require(plan["StackId"] == stack_arn and plan["StackName"] == STACK and plan["ChangeSetId"] == change_set_arn
            and plan["Status"] == "CREATE_COMPLETE" and plan["ExecutionStatus"] == "AVAILABLE"
            and not any(plan.get(field) for field in ("NextToken", "IncludeNestedStacks", "ParentChangeSetId", "RootChangeSetId",
                                                      "Capabilities", "NotificationARNs", "ImportExistingResources", "DeploymentMode")),
            "Upgrade change set is incomplete, executed or outside the reviewed scope")
    parameters = plan["Parameters"]
    require(len(parameters) == 2 and all(not row.get("ResolvedValue") for row in parameters)
            and {row["ParameterKey"]: row["ParameterValue"] for row in parameters}
            == {"PostgresMinorVersion": previous_version, "HybridPostgresVersion": "18.7"},
            "Upgrade parameters differ from the reviewed versions")
    changes = plan["Changes"]
    resources = {row["ResourceChange"]["LogicalResourceId"]: row["ResourceChange"] for row in changes}
    require(len(changes) == 2 and all(row["Type"] == "Resource" for row in changes)
            and set(resources) == {"Database", "DatabaseHybridParameters"},
            "Upgrade must change only the database and add its hybrid TLS group")
    database, group = resources["Database"], resources["DatabaseHybridParameters"]
    require(database["Action"] == "Modify" and database["ResourceType"] == "AWS::RDS::DBInstance"
            and database.get("PhysicalResourceId") == DATABASE and database.get("Replacement") in {"False", "Conditional"}
            and group["Action"] == "Add" and group["ResourceType"] == "AWS::RDS::DBParameterGroup"
            and not group.get("PhysicalResourceId") and group.get("Replacement") in (None, "False"),
            "Change set would replace the ledger or differs from the reviewed resource scope")
    if database["Replacement"] == "Conditional":
        details = [row["Target"] for row in database.get("Details", [])]
        expected = {"EngineVersion": "Never", "AllowMajorVersionUpgrade": "Never",
                    "DBParameterGroupName": "Conditionally"}
        require({row.get("Name") for row in details} == expected.keys()
                and all(row.get("Attribute") == "Properties" and row.get("RequiresRecreation") == expected[row["Name"]]
                        for row in details),
                "Conditional replacement must originate solely from the reviewed parameter group switch")
        policy_body = aws("cloudformation", "get-stack-policy", "--stack-name", stack_arn).get("StackPolicyBody")
        denied = set()
        if policy_body:
            for statement in json.loads(policy_body)["Statement"]:
                if (statement.get("Effect") != "Deny" or statement.get("Principal") != "*"
                        or any(key in statement for key in ("Condition", "NotAction", "NotResource"))):
                    continue
                scope_set, action_set = statement.get("Resource"), statement.get("Action")
                if isinstance(scope_set, str):
                    scope_set = [scope_set]
                if isinstance(action_set, str):
                    action_set = [action_set]
                if scope_set and action_set and {"LogicalResourceId/Database", "*"}.intersection(scope_set):
                    denied.update(action_set)
        require("Update:*" in denied or {"Update:Replace", "Update:Delete"}.issubset(denied),
                "Conditional replacement requires a live stack policy denying replacement and removal of Database")
    body = aws("cloudformation", "get-template", *scope, "--template-stage", "Original")["TemplateBody"]
    require(isinstance(body, str) and sha256(body.encode("utf-8")).hexdigest() == template_sha256,
            "AWS original upgrade template does not match the reviewed bytes")
    versions = aws("rds", "describe-db-engine-versions", "--engine", "postgres", "--engine-version",
                   "17.12")["DBEngineVersions"]
    require(len(versions) == 1 and versions[0]["EngineVersion"] == "17.12"
            and any(row["EngineVersion"] == "18.7" and row["IsMajorVersionUpgrade"] is True
                    for row in versions[0]["ValidUpgradeTarget"]),
            "RDS did not confirm PostgreSQL 18.7 as an available major upgrade")
    require_orderable_ledger_engine(aws, "18.7")
    return {"status": "PRIVATE_BASE_LEDGER_HYBRID_UPGRADE_CHANGE_SET_VERIFIED",
            "observedAt": datetime.now(timezone.utc).isoformat(), "account": ACCOUNT, "region": REGION,
            "stackArn": stack_arn, "changeSetArn": change_set_arn, "templateSha256": template_sha256,
            "databaseResourceId": resource_id, "sourceVersion": "17.12", "targetVersion": "18.7",
            "databaseReplacement": False, "replacementPreview": database["Replacement"],
            "replacementBlockedByStackPolicy": database["Replacement"] == "Conditional",
            "deploymentExecuted": False, "financialExecutionEnabled": False}


def prepare_foundation_restore(stack_arn, snapshot_arn, run_id, aws=aws_read, *, hybrid_parameter_group=None):
    require(re.fullmatch(r"[a-f0-9]{12}", run_id), "Expected a unique 12-character hexadecimal restore ID")
    snapshot_id = "orio-base-ledger-checkpoint-" + run_id
    require(snapshot_arn == f"arn:aws:rds:{REGION}:{ACCOUNT}:snapshot:{snapshot_id}",
            "Expected the exact same-account restore checkpoint ARN")
    source = verify_foundation(stack_arn, aws, hybrid_parameter_group=hybrid_parameter_group)
    snapshots = aws("rds", "describe-db-snapshots", "--db-snapshot-identifier", snapshot_id)["DBSnapshots"]
    require(len(snapshots) == 1, "Expected one available restore checkpoint")
    snapshot = snapshots[0]
    require(snapshot["DBSnapshotArn"] == snapshot_arn and snapshot["DBSnapshotIdentifier"] == snapshot_id
            and snapshot["DBInstanceIdentifier"] == DATABASE and snapshot["DbiResourceId"] == source["databaseResourceId"]
            and snapshot["Status"] == "available" and snapshot["SnapshotType"] == "manual"
            and snapshot["Encrypted"] is True and snapshot["KmsKeyId"] == source["databaseEncryptionKeyArn"]
            and re.fullmatch(rf"arn:aws:kms:{REGION}:{ACCOUNT}:key/{UUID}", snapshot["KmsKeyId"])
            and snapshot["VpcId"] == source["vpcId"] and snapshot["Engine"] == "postgres"
            and snapshot["EngineVersion"] == source["databaseEngineVersion"] and snapshot["AllocatedStorage"] == 20,
            "Restore checkpoint differs from the verified source database")
    attributes = aws("rds", "describe-db-snapshot-attributes", "--db-snapshot-identifier", snapshot_id)["DBSnapshotAttributesResult"]
    restore_attributes = [attr for attr in attributes["DBSnapshotAttributes"] if attr["AttributeName"] == "restore"]
    require(attributes["DBSnapshotIdentifier"] == snapshot_id and len(restore_attributes) == 1
            and restore_attributes[0]["AttributeValues"] == [], "Restore checkpoint is shared or its permissions are unknown")

    clone_id = "orio-base-ledger-restore-" + run_id
    template = {
        "AWSTemplateFormatVersion": "2010-09-09",
        "Description": "Disposable isolated restore of a verified ORIO Base ledger checkpoint",
        "Conditions": {"Target": {"Fn::And": [
            {"Fn::Equals": [{"Ref": "AWS::AccountId"}, ACCOUNT]}, {"Fn::Equals": [{"Ref": "AWS::Region"}, REGION]},
        ]}},
        "Resources": {
            "RestoreGroup": {"Type": "AWS::EC2::SecurityGroup", "Condition": "Target", "Properties": {
                "GroupDescription": "Closed ingress and no routed egress for the disposable restore",
                "VpcId": source["vpcId"], "SecurityGroupIngress": [],
                "SecurityGroupEgress": [{"IpProtocol": "tcp", "FromPort": 1, "ToPort": 1, "CidrIp": "127.0.0.1/32"}],
            }},
            "RestoreDatabase": {"Type": "AWS::RDS::DBInstance", "Condition": "Target", "DeletionPolicy": "Delete",
                                "UpdateReplacePolicy": "Delete", "Properties": {
                "DBInstanceIdentifier": clone_id, "DBSnapshotIdentifier": snapshot_arn,
                "DBInstanceClass": "db.t4g.medium", "DBSubnetGroupName": source["databaseSubnetGroup"],
                "DBParameterGroupName": source["databaseParameterGroup"],
                "VPCSecurityGroups": [{"Fn::GetAtt": ["RestoreGroup", "GroupId"]}],
                "PubliclyAccessible": False, "MultiAZ": False, "BackupRetentionPeriod": 0,
                "AutoMinorVersionUpgrade": False, "DeletionProtection": False, "DeleteAutomatedBackups": True,
                "EnableIAMDatabaseAuthentication": False,
            }},
        },
    }
    body = (json.dumps(template, indent=2) + "\n").encode("utf-8")
    receipt = {"status": "PRIVATE_BASE_LEDGER_RESTORE_TEMPLATE_PREPARED", "sourceStackArn": stack_arn,
               "sourceResourceId": source["databaseResourceId"], "snapshotArn": snapshot_arn,
               "snapshotDatabaseTime": snapshot.get("SnapshotDatabaseTime"), "cloneIdentifier": clone_id,
               "encryptionKeyArn": snapshot["KmsKeyId"], "postgresVersion": snapshot["EngineVersion"],
               "vpcId": source["vpcId"], "dataSubnets": source["databaseDataSubnets"],
               "templateSha256": sha256(body).hexdigest(), "deploymentExecuted": False,
               "restoreTestPerformed": False, "financialExecutionEnabled": False}
    if hybrid_parameter_group:
        receipt["databaseParameterGroup"] = source["databaseParameterGroup"]
        receipt["databaseTlsProfile"] = source["databaseTlsProfile"]
    return body, receipt


def verify_foundation_restore(stack_arn, restore_stack_arn, snapshot_arn, run_id, template_sha256, aws=aws_read,
                              *, hybrid_parameter_group=None):
    require(re.fullmatch(r"[a-f0-9]{12}", run_id) and re.fullmatch(r"[a-f0-9]{64}", template_sha256),
            "Expected the exact reviewed restore run ID and template SHA-256")
    clone_id = "orio-base-ledger-restore-" + run_id
    require(re.fullmatch(rf"{CF_PREFIX}:stack/{clone_id}/{UUID}", restore_stack_arn),
            "Expected the exact disposable restore stack ARN")
    body, expected = prepare_foundation_restore(stack_arn, snapshot_arn, run_id, aws,
                                                hybrid_parameter_group=hybrid_parameter_group)
    require(expected["templateSha256"] == template_sha256, "Current source or checkpoint differs from the approved restore template")
    found = aws("cloudformation", "describe-stacks", "--stack-name", restore_stack_arn)["Stacks"]
    require(len(found) == 1 and found[0]["StackId"] == restore_stack_arn and found[0]["StackName"] == clone_id
            and found[0]["StackStatus"] == "CREATE_COMPLETE" and not found[0].get("ParentId"),
            "Exact disposable restore stack is unavailable")
    deployed = aws("cloudformation", "get-template", "--stack-name", restore_stack_arn,
                   "--template-stage", "Original")["TemplateBody"]
    require(isinstance(deployed, str) and deployed.encode("utf-8") == body, "Deployed restore template differs from the exact checkpoint plan")
    rows = aws("cloudformation", "list-stack-resources", "--stack-name", restore_stack_arn)["StackResourceSummaries"]
    resources = {row["LogicalResourceId"]: row for row in rows}
    kinds = {"RestoreDatabase": "AWS::RDS::DBInstance", "RestoreGroup": "AWS::EC2::SecurityGroup"}
    require(len(rows) == len(kinds) and resources.keys() == kinds.keys()
            and all(resources[name]["ResourceType"] == kind and resources[name]["ResourceStatus"] == "CREATE_COMPLETE"
                    for name, kind in kinds.items()) and resources["RestoreDatabase"]["PhysicalResourceId"] == clone_id,
            "Disposable restore resources differ from the reviewed stack")
    group_id = resources["RestoreGroup"]["PhysicalResourceId"]
    require(re.fullmatch(r"sg-(?:[0-9a-f]{8}|[0-9a-f]{17})", group_id), "Invalid disposable restore security group identity")
    groups = aws("ec2", "describe-security-groups", "--group-ids", group_id)["SecurityGroups"]
    require(len(groups) == 1 and groups[0]["GroupId"] == group_id and groups[0]["VpcId"] == expected["vpcId"]
            and groups[0]["OwnerId"] == ACCOUNT and groups[0]["IpPermissions"] == [], "Restore database ingress is not closed")
    egress = groups[0]["IpPermissionsEgress"]
    require(len(egress) == 1 and egress[0]["IpProtocol"] == "tcp" and egress[0]["FromPort"] == egress[0]["ToPort"] == 1
            and [rule["CidrIp"] for rule in egress[0]["IpRanges"]] == ["127.0.0.1/32"]
            and not any(egress[0].get(field) for field in ("Ipv6Ranges", "PrefixListIds", "UserIdGroupPairs")),
            "Restore database egress differs from the closed group")
    databases = aws("rds", "describe-db-instances", "--db-instance-identifier", clone_id)["DBInstances"]
    require(len(databases) == 1, "Expected one disposable restored instance")
    clone = databases[0]
    subnet, endpoint = clone["DBSubnetGroup"], clone["Endpoint"]
    properties = json.loads(body)["Resources"]["RestoreDatabase"]["Properties"]
    require(clone["DBInstanceIdentifier"] == clone_id and clone["DBInstanceArn"] == f"arn:aws:rds:{REGION}:{ACCOUNT}:db:{clone_id}"
            and re.fullmatch(r"db-[A-Z0-9]{8,64}", clone["DbiResourceId"]) and clone["DbiResourceId"] != expected["sourceResourceId"]
            and clone["DBInstanceStatus"] == "available" and clone["Engine"] == "postgres"
            and clone["EngineVersion"] == expected["postgresVersion"] and clone["DBInstanceClass"] == "db.t4g.medium"
            and clone["StorageEncrypted"] is True and clone["KmsKeyId"] == expected["encryptionKeyArn"] and clone["AllocatedStorage"] == 20
            and all(clone[setting] is False for setting in ("PubliclyAccessible", "MultiAZ", "IAMDatabaseAuthenticationEnabled", "DeletionProtection"))
            and clone["BackupRetentionPeriod"] == 0 and clone["MasterUsername"] == "orio_base_admin"
            and re.fullmatch(rf"{clone_id}\.[a-z0-9]+\.{REGION}\.rds\.amazonaws\.com", endpoint["Address"]) and endpoint["Port"] == 5432
            and clone["VpcSecurityGroups"] == [{"VpcSecurityGroupId": group_id, "Status": "active"}]
            and subnet["DBSubnetGroupName"] == properties["DBSubnetGroupName"] and subnet["VpcId"] == expected["vpcId"]
            and sorted(item["SubnetIdentifier"] for item in subnet["Subnets"]) == expected["dataSubnets"]
            and clone["DBParameterGroups"] == [{"DBParameterGroupName": properties["DBParameterGroupName"], "ParameterApplyStatus": "in-sync"}],
            "Restored instance identity, encryption or isolation differs from the reviewed foundation")
    return {**expected, "status": "PRIVATE_BASE_LEDGER_RESTORE_OBSERVED", "observedAt": datetime.now(timezone.utc).isoformat(),
            "restoreStackArn": restore_stack_arn, "cloneResourceId": clone["DbiResourceId"], "cloneSecurityGroupId": group_id,
            "deploymentExecuted": True, "closedIngress": True, "tlsRequired": True, "ledgerIntegrityVerified": False}


def verify_foundation_restore_teardown(stack_arn, receipt_bytes, receipt_sha256, audit_bytes, audit_sha256, aws=aws_read):
    require(len(receipt_bytes) <= 8192 and sha256(receipt_bytes).hexdigest() == receipt_sha256,
            "Expected the independently pinned physical restore receipt")
    receipt = json.loads(receipt_bytes)
    require(isinstance(receipt, dict) and receipt.get("status") == "PRIVATE_BASE_LEDGER_RESTORE_OBSERVED"
            and receipt.get("sourceStackArn") == stack_arn and re.fullmatch(rf"{CF_PREFIX}:stack/{STACK}/{UUID}", stack_arn)
            and receipt.get("deploymentExecuted") is True and receipt.get("financialExecutionEnabled") is False,
            "Restore receipt does not identify the verified source and disposable deployment")
    clone = receipt["cloneIdentifier"]
    clone_id = receipt["cloneResourceId"]
    source_id = receipt["sourceResourceId"]
    group = receipt["cloneSecurityGroupId"]
    restore_arn = receipt["restoreStackArn"]
    match = re.fullmatch(r"orio-base-ledger-restore-([a-f0-9]{12})", clone)
    require(match and re.fullmatch(rf"{CF_PREFIX}:stack/{clone}/{UUID}", restore_arn)
            and clone_id != source_id and all(re.fullmatch(r"db-[A-Z0-9]{8,64}", value) for value in (clone_id, source_id))
            and re.fullmatch(r"sg-(?:[0-9a-f]{8}|[0-9a-f]{17})", group), "Invalid physical teardown identities")
    checkpoint = "orio-base-ledger-checkpoint-" + match.group(1)
    require(receipt["snapshotArn"] == f"arn:aws:rds:{REGION}:{ACCOUNT}:snapshot:{checkpoint}", "Unexpected teardown checkpoint")
    require(0 < len(audit_bytes) <= 8192 and sha256(audit_bytes).hexdigest() == audit_sha256,
            "Expected the independently pinned restore SQL audit")
    audit = json.loads(audit_bytes)
    require(isinstance(audit, dict) and audit.get("status") == "BASE_LEDGER_RESTORED_JOURNAL_MATCHED"
            and audit.get("sourceResourceId") == source_id and audit.get("cloneResourceId") == clone_id
            and audit.get("metadataSha256") == receipt_sha256 and audit.get("checkpointArn") == receipt["snapshotArn"]
            and audit.get("financialExecutionEnabled") is False, "SQL audit differs from the exact disposable restore")
    secret = audit.get("cloneManagedSecretArn")
    source_secret_digest = audit.get("sourceCredentialArnSha256")
    require(isinstance(secret, str) and re.fullmatch(RDS_SECRET_ARN, secret)
            and isinstance(source_secret_digest, str) and re.fullmatch(r"[a-f0-9]{64}", source_secret_digest)
            and sha256(secret.encode()).hexdigest() != source_secret_digest,
            "Unexpected or reused restore credential")
    require(aws("sts", "get-caller-identity")["Account"] == ACCOUNT, "Unexpected AWS account")
    stacks = aws("cloudformation", "describe-stacks", "--stack-name", restore_arn)["Stacks"]
    require(len(stacks) == 1 and stacks[0]["StackId"] == restore_arn and stacks[0]["StackStatus"] == "DELETE_COMPLETE",
            "Disposable restore stack is still present or deletion is unverified")
    rows = aws("cloudformation", "list-stack-resources", "--stack-name", restore_arn)["StackResourceSummaries"]
    expected = {"RestoreDatabase": ("AWS::RDS::DBInstance", clone), "RestoreGroup": ("AWS::EC2::SecurityGroup", group)}
    require(len(rows) == 2 and {row["LogicalResourceId"]: (row["ResourceType"], row["PhysicalResourceId"]) for row in rows} == expected
            and all(row["ResourceStatus"] == "DELETE_COMPLETE" for row in rows), "Physical restore stack deletions did not match")

    for service, operation, selector, field, reason in (
        ("rds", "describe-db-instances", f"Name=dbi-resource-id,Values={clone_id}", "DBInstances", "restored database"),
        ("rds", "describe-db-instances", f"Name=db-instance-id,Values={clone}", "DBInstances", "restore identifier"),
        ("rds", "describe-db-snapshots", f"Name=dbi-resource-id,Values={clone_id}", "DBSnapshots", "restore snapshot"),
        ("rds", "describe-db-snapshots", f"Name=db-snapshot-id,Values={checkpoint}", "DBSnapshots", "test checkpoint"),
        ("rds", "describe-db-instance-automated-backups", f"Name=dbi-resource-id,Values={clone_id}", "DBInstanceAutomatedBackups", "restore backup"),
        ("ec2", "describe-security-groups", f"Name=group-id,Values={group}", "SecurityGroups", "restore security group"),
        ("ec2", "describe-network-interfaces", f"Name=group-id,Values={group}", "NetworkInterfaces", "restore network interface"),
    ):
        result = aws(service, operation, "--filters", selector, "--no-paginate")
        require(result[field] == [] and not result.get("NextToken") and not result.get("Marker"),
                f"The {reason} may still exist")
    sources = aws("rds", "describe-db-instances", "--db-instance-identifier", DATABASE)["DBInstances"]
    require(len(sources) == 1 and sources[0]["DbiResourceId"] == source_id
            and sources[0]["DBInstanceArn"] == f"arn:aws:rds:{REGION}:{ACCOUNT}:db:{DATABASE}"
            and sources[0]["DBInstanceStatus"] == "available" and sources[0]["StorageEncrypted"] is True
            and sources[0]["PubliclyAccessible"] is False, "Original private ledger instance is not verified available")
    live_source_secret = sources[0].get("MasterUserSecret", {})
    source_arn = live_source_secret.get("SecretArn")
    require(live_source_secret.get("SecretStatus") == "active" and isinstance(source_arn, str)
            and re.fullmatch(RDS_SECRET_ARN, source_arn) and sha256(source_arn.encode()).hexdigest() == source_secret_digest,
            "Original managed credential does not match the audited source")
    try:
        aws("secretsmanager", "describe-secret", "--secret-id", secret)
    except subprocess.CalledProcessError as error:
        require(isinstance(error.stderr, bytes) and re.search(
            rb"\(ResourceNotFoundException\) when calling the DescribeSecret operation", error.stderr),
            "AWS did not confirm the clone credential was removed")
    else:
        raise ValueError("The clone credential may still exist or be pending deletion")
    return {"status": "PRIVATE_BASE_LEDGER_RESTORE_TEARDOWN_VERIFIED", "observedAt": datetime.now(timezone.utc).isoformat(),
            "sourceStackArn": stack_arn, "restoreStackArn": restore_arn, "sourceResourceId": source_id,
            "cloneResourceId": clone_id, "restoreReceiptSha256": receipt_sha256, "checkpointDeleted": True,
            "restoreAuditSha256": audit_sha256, "cloneCredentialRemoved": True,
            "originalInstanceAvailable": True, "financialExecutionEnabled": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stack_arn")
    parser.add_argument("--hybrid-parameter-group", metavar="NAME",
                        help="Require the exact attached PostgreSQL 18 hybrid TLS group for readback or restore")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--review-change-set", nargs=3, metavar=("ARN", "TEMPLATE_SHA256", "POSTGRES_MINOR"),
                       help="Verify an available, unexecuted foundation change set")
    modes.add_argument("--review-hybrid-upgrade", nargs=3, metavar=("ARN", "TEMPLATE_SHA256", "DB_RESOURCE_ID"),
                       help="Verify the unexecuted in-place PostgreSQL 18.7 change set")
    modes.add_argument("--prepare-restore", nargs=3, metavar=("CHECKPOINT_ARN", "RUN_ID", "NEW_TEMPLATE"),
                       help="Prepare an isolated restore template from an existing verified checkpoint")
    modes.add_argument("--verify-restore", nargs=4, metavar=("RESTORE_STACK_ARN", "CHECKPOINT_ARN", "RUN_ID", "TEMPLATE_SHA256"),
                       help="Verify an already restored, isolated instance without opening a database session")
    modes.add_argument("--verify-restore-teardown", nargs=4,
                       metavar=("RESTORE_RECEIPT", "RECEIPT_SHA256", "RESTORE_AUDIT", "AUDIT_SHA256"),
                       help="Read back completed teardown for the exact previously inspected restore")
    args = parser.parse_args()
    if args.hybrid_parameter_group is not None and (args.review_change_set or args.review_hybrid_upgrade or args.verify_restore_teardown):
        parser.error("--hybrid-parameter-group applies to foundation readback, restore preparation and restore verification")
    profile = {"hybrid_parameter_group": args.hybrid_parameter_group}
    try:
        if args.prepare_restore:
            snapshot_arn, run_id, template_path = args.prepare_restore
            body, result = prepare_foundation_restore(args.stack_arn, snapshot_arn, run_id, **profile)
            with Path(template_path).open("xb") as template:
                template.write(body)
        elif args.review_change_set:
            result = verify_foundation_change_set(args.stack_arn, *args.review_change_set)
        elif args.review_hybrid_upgrade:
            result = verify_hybrid_upgrade_change_set(args.stack_arn, *args.review_hybrid_upgrade)
        elif args.verify_restore:
            result = verify_foundation_restore(args.stack_arn, *args.verify_restore, **profile)
        elif args.verify_restore_teardown:
            receipt_path, receipt_sha256, audit_path, audit_sha256 = args.verify_restore_teardown
            with Path(receipt_path).open("rb") as receipt, Path(audit_path).open("rb") as audit:
                result = verify_foundation_restore_teardown(args.stack_arn, receipt.read(8193), receipt_sha256,
                                                            audit.read(8193), audit_sha256)
        else:
            result = verify_foundation(args.stack_arn, **profile)
        print(json.dumps(result))
    except ValueError as exc:
        parser.exit(1, f"Foundation not verified. {exc}\n")
    except (KeyError, TypeError, OSError, subprocess.SubprocessError):
        parser.exit(1, "Foundation not verified. AWS metadata was unavailable or incomplete.\n")


if __name__ == "__main__":
    main()
