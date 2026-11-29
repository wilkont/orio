"""Read-only q2 maintenance admission. No secret values, SQL, or resource creation."""
import argparse
import json
import runpy
from pathlib import Path
import re

_closure = runpy.run_path(str(Path(__file__).with_name("verify-q2-foundation-closure.py")))
ACCOUNT, REGION, DB, STACK_PATTERN, TEMPLATE = (_closure[k] for k in ("ACCOUNT", "REGION", "DB", "STACK_PATTERN", "TEMPLATE"))
aws_read, require, eip_selector = (_closure[k] for k in ("read_aws", "require", "eip_selector"))

def expected(string, pattern):
    return isinstance(string, str) and re.fullmatch(pattern, string)

def preflight(stack, aws=aws_read):
    require(expected(stack, STACK_PATTERN), "Expected the separately reviewed exact q2 stack ARN")
    require(aws("sts","get-caller-identity")["Account"]==ACCOUNT,"Wrong account")
    page=aws("cloudformation","describe-stacks","--stack-name",stack)
    stacks=page["Stacks"]
    require(not page.get("NextToken") and len(stacks)==1 and stacks[0]["StackId"]==stack and stacks[0]["StackStatus"]=="CREATE_COMPLETE",
            "Exact q2 foundation has not completed")
    outputs=stacks[0]["Outputs"]
    out={item["OutputKey"]:item["OutputValue"] for item in outputs}
    require(len(outputs)==7 and set(out)=={"Vpc","PrivateComputeSubnet","MaintenanceGroup","WorkerGroup",
                                        "DatabaseIdentifier","DatabaseResourceId","DatabaseHost"},
            "Unrecognized foundation outputs")
    require(out["DatabaseIdentifier"]==DB and expected(out["DatabaseResourceId"],r"db-[A-Z0-9]+")
            and expected(out["DatabaseHost"],re.escape(DB)+r"\.[a-z0-9]+\.us-east-1\.rds\.amazonaws\.com")
            and expected(out["Vpc"],r"vpc-[0-9a-f]{8,17}")
            and expected(out["PrivateComputeSubnet"],r"subnet-[0-9a-f]{8,17}")
            and all(expected(out[k],r"sg-[0-9a-f]{8,17}") for k in ("MaintenanceGroup","WorkerGroup"))
            and out["MaintenanceGroup"]!=out["WorkerGroup"],"Non-q2 database or network identity")
    rows=aws("cloudformation","list-stack-resources","--stack-name",stack)
    require(not rows.get("NextToken") and len(rows["StackResourceSummaries"])==21,"Unexpected resource count or pagination")
    physical={r["LogicalResourceId"]:(r["PhysicalResourceId"],r["ResourceType"],r["ResourceStatus"]) for r in rows["StackResourceSummaries"]}
    template=json.loads(TEMPLATE.read_text(encoding="utf-8"))["Resources"]
    require(len(physical)==21 and physical.keys()==template.keys()
            and all(value[1:]==(template[key]["Type"],"CREATE_COMPLETE") for key,value in physical.items()),
            "Unexpected or nonterminal resource inventory")
    require(expected(physical["Nat"][0],r"nat-[a-f0-9]{8,17}"),"Malformed NAT identity")
    eip_selector(physical["NatAddress"][0])
    def pinned(id,value,kind):
        return physical.get(id)==(value,kind,"CREATE_COMPLETE")
    require(all(pinned(k,out[v],t) for k,v,t in (
        ("Network","Vpc","AWS::EC2::VPC"),("Compute","PrivateComputeSubnet","AWS::EC2::Subnet"),
        ("MaintenanceSecurity","MaintenanceGroup","AWS::EC2::SecurityGroup"),("WorkerSecurity","WorkerGroup","AWS::EC2::SecurityGroup"),
        ("Database","DatabaseIdentifier","AWS::RDS::DBInstance"))),
        "Actual physical resources do not match q2 stack outputs")
    items=aws("rds","describe-db-instances","--db-instance-identifier",DB)["DBInstances"]
    require(len(items)==1,"Exact qualification database not found")
    db=items[0]
    pg=db.get("DBParameterGroups")
    secret=db.get("MasterUserSecret") or {}
    secret_arn=secret.get("SecretArn")
    require(db.get("DBInstanceArn")==f"arn:aws:rds:{REGION}:{ACCOUNT}:db:{DB}"
            and db.get("DbiResourceId")==out["DatabaseResourceId"] and db.get("DBInstanceStatus")=="available"
            and db.get("Engine")=="postgres" and expected(db.get("EngineVersion"),r"17(?:\.[0-9]+)*")
            and db.get("DBInstanceClass")=="db.t4g.micro" and db.get("StorageType")=="gp3"
            and db.get("AllocatedStorage")==20 and db.get("MultiAZ") is False
            and db.get("StorageEncrypted") is True and db.get("PubliclyAccessible") is False
            and db.get("IAMDatabaseAuthenticationEnabled") is True and db.get("MasterUsername")=="orio_qualification_admin"
            and db.get("Endpoint",{}).get("Address")==out["DatabaseHost"] and db["Endpoint"]["Port"]==5432
            and db.get("DBSubnetGroup",{}).get("VpcId")==out["Vpc"]
            and db.get("DBSubnetGroup",{}).get("DBSubnetGroupName")==physical["DatabaseSubnets"][0]
            and db.get("VpcSecurityGroups")==[{"VpcSecurityGroupId":physical["DatabaseSecurity"][0],"Status":"active"}]
            and pg==[{"DBParameterGroupName":physical["DatabaseParameters"][0],"ParameterApplyStatus":"in-sync"}]
            and expected(secret_arn,r"arn:aws:secretsmanager:us-east-1:720232346199:secret:rds!db-[A-Za-z0-9-]+")
            and secret.get("SecretStatus")=="active",
            "Private RDS identity, encryption, readiness, or stack ownership not proven")
    page=aws("rds","describe-db-parameters","--db-parameter-group-name",physical["DatabaseParameters"][0],"--source","user")
    require(not page.get("Marker") and not page.get("NextToken") and
            [p["ParameterValue"] for p in page["Parameters"] if p["ParameterName"]=="rds.force_ssl"]==["1"],
            "TLS not proven by the effective parameter group")
    return {"status":"Q2_MAINTENANCE_TARGET_VERIFIED_READ_ONLY","account":ACCOUNT,"region":REGION,
            "physicalOutputs":out,"closureInventory":{"stackArn":stack,"database":DB,"vpc":out["Vpc"],
            "nat":physical["Nat"][0],"eip":physical["NatAddress"][0],"secretArn":secret_arn},
            "secretValueRead":False,"sqlRun":False,"maintenanceAccessGranted":False}

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("expected_stack_arn")
    args = parser.parse_args()
    try:
        print(json.dumps(preflight(args.expected_stack_arn)))
    except (ValueError, RuntimeError, OSError, KeyError, IndexError, TypeError) as err:
        parser.exit(1, f"Maintenance target is not verified: {err}\n")


if __name__ == "__main__":
    main()
