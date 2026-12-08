import importlib.util
from pathlib import Path
import unittest


SPEC = importlib.util.spec_from_file_location("foundation", Path(__file__).with_name("verify-base-ledger-foundation.py"))
FOUNDATION = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(FOUNDATION)
ACCOUNT = FOUNDATION.ACCOUNT
STACK = f"arn:aws:cloudformation:us-east-1:{ACCOUNT}:stack/{FOUNDATION.STACK}/a30d8b27-925e-41de-92be-8dbffd21c891"
DATABASE = FOUNDATION.DATABASE


def aws_fixture():
    kinds = {"Network": "EC2::VPC", "DatabaseSecurity": "EC2::SecurityGroup", "Database": "RDS::DBInstance",
             "DatabaseSubnets": "RDS::DBSubnetGroup", "DatabaseParameters": "RDS::DBParameterGroup"}
    subnets = ["DataA", "DataB", "ComputeA", "ComputeB"]
    kinds.update({name: "EC2::Subnet" for name in subnets})
    kinds.update({name + "Routes": "EC2::SubnetRouteTableAssociation" for name in subnets})
    kinds.update(DataRoutes="EC2::RouteTable", ComputeRoutes="EC2::RouteTable")
    stack_resources = [dict(LogicalResourceId=name, PhysicalResourceId=DATABASE if name == "Database" else name,
                            ResourceType="AWS::" + kind, ResourceStatus="CREATE_COMPLETE") for name, kind in kinds.items()]
    local = [dict(DestinationCidrBlock="10.79.0.0/24", GatewayId="local", State="active")]
    associations = lambda names: [dict(SubnetId=name, Main=False, AssociationState={"State": "associated"}) for name in names]
    routes = [dict(VpcId="Network", RouteTableId=name, Routes=local.copy(), Associations=connections)
              for name, connections in [("Default", [dict(Main=True)]), ("DataRoutes", associations(subnets[:2])),
                                        ("ComputeRoutes", associations(subnets[2:]))]]
    db = dict(DBInstanceArn=f"arn:aws:rds:us-east-1:{ACCOUNT}:db:{DATABASE}", DbiResourceId="db-EXACT123",
              DBName="orio_base_ledger", DBInstanceStatus="available", Engine="postgres", EngineVersion="17.5",
              DBInstanceClass="db.t4g.medium", StorageType="gp3", AllocatedStorage=20, PubliclyAccessible=False,
              StorageEncrypted=True, MultiAZ=True, BackupRetentionPeriod=14, IAMDatabaseAuthenticationEnabled=True,
              MasterUsername="orio_base_admin", MasterUserSecret={"SecretStatus": "active", "SecretArn": "unreported"},
              Endpoint={"Address": f"{DATABASE}.example.us-east-1.rds.amazonaws.com", "Port": 5432},
              DBSubnetGroup={"VpcId": "Network", "DBSubnetGroupName": "DatabaseSubnets",
                             "Subnets": [{"SubnetIdentifier": name} for name in subnets[:2]]},
              VpcSecurityGroups=[{"VpcSecurityGroupId": "DatabaseSecurity", "Status": "active"}],
              DBParameterGroups=[{"DBParameterGroupName": "DatabaseParameters", "ParameterApplyStatus": "in-sync"}])
    return {
        ("sts", "get-caller-identity"): {"Account": ACCOUNT},
        ("cloudformation", "describe-stacks"): {"Stacks": [{"StackId": STACK, "StackStatus": "CREATE_COMPLETE"}]},
        ("cloudformation", "list-stack-resources"): {"StackResourceSummaries": stack_resources},
        ("ec2", "describe-subnets"): {"Subnets": [dict(VpcId="Network", SubnetId=name, MapPublicIpOnLaunch=False,
                                                      AvailabilityZoneId="use1-az" + str(i % 2)) for i, name in enumerate(subnets)]},
        ("ec2", "describe-route-tables"): {"RouteTables": routes},
        ("ec2", "describe-security-groups"): {"SecurityGroups": [dict(GroupId="DatabaseSecurity", VpcId="Network",
            IpPermissions=[], IpPermissionsEgress=[dict(IpProtocol="tcp", FromPort=5432, ToPort=5432,
                                                        IpRanges=[{"CidrIp": "10.79.0.0/26"}])])]},
        ("rds", "describe-db-instances"): {"DBInstances": [db]},
        ("rds", "describe-db-parameters"): {"Parameters": [dict(ParameterName="rds.force_ssl", ParameterValue="1", Source="system")]},
    }


class BaseLedgerFoundationTest(unittest.TestCase):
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
