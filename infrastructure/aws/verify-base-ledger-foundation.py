"""Read only the paused Base ledger foundation's AWS metadata."""
import argparse
from datetime import datetime, timezone
import json
import re
import subprocess


ACCOUNT = "720232346199"
REGION = "us-east-1"
DATABASE = "orio-base-ledger-prod"
STACK = "orio-base-ledger-production-foundation"
LIFECYCLE_COMPLETE = {"CREATE_COMPLETE", "UPDATE_COMPLETE"}


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def aws_read(service, operation, *args):
    result = subprocess.run(
        ["aws", service, operation, *args, "--region", REGION, "--output", "json", "--no-cli-pager"],
        capture_output=True, check=True, timeout=35,
    )
    return json.loads(result.stdout)


def verify_foundation(stack_arn, aws=aws_read):
    require(re.fullmatch(rf"arn:aws:cloudformation:{REGION}:{ACCOUNT}:stack/{STACK}/[0-9a-f-]{{36}}", stack_arn),
            "Expected the exact production ledger foundation stack ARN")
    require(aws("sts", "get-caller-identity")["Account"] == ACCOUNT, "Unexpected AWS account")
    page = aws("cloudformation", "describe-stacks", "--stack-name", stack_arn)
    stacks = page["Stacks"]
    require(not page.get("NextToken") and len(stacks) == 1 and stacks[0]["StackId"] == stack_arn
            and stacks[0]["StackStatus"] in LIFECYCLE_COMPLETE, "Exact foundation stack is unavailable")
    rows = aws("cloudformation", "list-stack-resources", "--stack-name", stack_arn)["StackResourceSummaries"]
    resources = {item["LogicalResourceId"]: item for item in rows}
    expected_kinds = {
        "Network": "VPC", "DataA": "Subnet", "DataB": "Subnet", "ComputeA": "Subnet", "ComputeB": "Subnet",
        "DataRoutes": "RouteTable", "ComputeRoutes": "RouteTable", "DatabaseSecurity": "SecurityGroup",
        **{name + "Routes": "SubnetRouteTableAssociation" for name in ("DataA", "DataB", "ComputeA", "ComputeB")},
    }
    expected_kinds = {name: "AWS::EC2::" + kind for name, kind in expected_kinds.items()}
    expected_kinds.update(Database="AWS::RDS::DBInstance", DatabaseSubnets="AWS::RDS::DBSubnetGroup",
                          DatabaseParameters="AWS::RDS::DBParameterGroup")
    require(len(rows) == len(resources) and resources.keys() == expected_kinds.keys()
            and all(resources[name]["ResourceType"] == kind and resources[name]["ResourceStatus"] in LIFECYCLE_COMPLETE
                    for name, kind in expected_kinds.items()), "Foundation has unexpected or incomplete resources")
    ids = {name: item["PhysicalResourceId"] for name, item in resources.items()}
    require(ids["Database"] == DATABASE, "Database identity differs from the production foundation")
    vpc = ids["Network"]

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
    require(db["DBInstanceArn"] == f"arn:aws:rds:{REGION}:{ACCOUNT}:db:{DATABASE}"
            and re.fullmatch(r"db-[A-Z0-9]{8,64}", db["DbiResourceId"])
            and db["DBName"] == "orio_base_ledger" and db["DBInstanceStatus"] == "available"
            and db["Engine"] == "postgres" and re.fullmatch(r"17\.[0-9]+", db["EngineVersion"])
            and db["DBInstanceClass"] == "db.t4g.medium" and db["StorageType"] == "gp3" and db["AllocatedStorage"] == 20
            and db["PubliclyAccessible"] is False and db["StorageEncrypted"] is True and db["MultiAZ"] is True
            and db["BackupRetentionPeriod"] == 14 and db["IAMDatabaseAuthenticationEnabled"] is True
            and db["MasterUsername"] == "orio_base_admin" and db["MasterUserSecret"]["SecretStatus"] == "active"
            and re.fullmatch(r"orio-base-ledger-prod\.[a-z0-9]+\.us-east-1\.rds\.amazonaws\.com", endpoint["Address"])
            and endpoint["Port"] == 5432 and group["VpcId"] == vpc and group["DBSubnetGroupName"] == ids["DatabaseSubnets"]
            and len(group["Subnets"]) == 2 and {s["SubnetIdentifier"] for s in group["Subnets"]} == data_subnets
            and db["VpcSecurityGroups"] == [{"VpcSecurityGroupId": ids["DatabaseSecurity"], "Status": "active"}]
            and db["DBParameterGroups"] == [{"DBParameterGroupName": ids["DatabaseParameters"], "ParameterApplyStatus": "in-sync"}],
            "Database identity, privacy, backup or admission settings differ")
    params = aws("rds", "describe-db-parameters", "--db-parameter-group-name", ids["DatabaseParameters"])["Parameters"]
    ssl = [p for p in params if p["ParameterName"] == "rds.force_ssl"]
    require(len(ssl) == 1 and ssl[0]["ParameterValue"] == "1" and ssl[0]["Source"] in {"system", "user"},
            "Effective PostgreSQL TLS enforcement was not verified")
    return {
        "status": "PRIVATE_BASE_LEDGER_FOUNDATION_OBSERVED", "observedAt": datetime.now(timezone.utc).isoformat(),
        "stackArn": stack_arn, "account": ACCOUNT, "region": REGION, "databaseArn": db["DBInstanceArn"],
        "databaseHost": endpoint["Address"], "databaseResourceId": db["DbiResourceId"],
        "vpcId": vpc, "databaseGroupId": ids["DatabaseSecurity"],
        "computeSubnets": [{"id": s["SubnetId"], "availabilityZoneId": s["AvailabilityZoneId"],
                            "availabilityZone": s.get("AvailabilityZone")} for s in sorted(subnets, key=lambda item: item["SubnetId"])
                           if s["SubnetId"] in compute_subnets],
        "closedIngress": True, "localRoutesOnly": True, "tlsRequired": True, "backupRetentionDays": 14,
        "latestRestorableTime": db.get("LatestRestorableTime"), "restoreTestPerformed": False,
        "ledgerSchemaVerified": False, "financialExecutionEnabled": False,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stack_arn")
    args = parser.parse_args()
    try:
        print(json.dumps(verify_foundation(args.stack_arn)))
    except ValueError as exc:
        parser.exit(1, f"Foundation not verified. {exc}\n")
    except (KeyError, TypeError, OSError, subprocess.SubprocessError):
        parser.exit(1, "Foundation not verified. AWS metadata was unavailable or incomplete.\n")


if __name__ == "__main__":
    main()
