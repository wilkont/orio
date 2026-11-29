"""Read-only closure proof for the exact ORIO q2 foundation. Never deletes resources."""

import argparse
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import subprocess


ACCOUNT = "720232346199"
REGION = "us-east-1"
DB = "orio-autonomous-qualification-q2"
STACK_PATTERN = (
    f"arn:aws:cloudformation:{REGION}:{ACCOUNT}:stack/{DB}-foundation/"
    "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
)
TEMPLATE = Path(__file__).with_name("autonomous-import-qualification-foundation.json")


def require(condition, message):
    if not condition:
        raise ValueError(message)


class AwsFailure(RuntimeError):
    def __init__(self, code):
        super().__init__(code or "unknown")
        self.code = code


def read_aws(service, operation, *args):
    # This RDS parameter list is intentionally complete, including engine defaults.
    # The exact group has already been bound to the disposable stack by the reader.
    pagination = [] if (service, operation) == ("rds", "describe-db-parameters") else ["--no-paginate"]
    result = subprocess.run(
        ["aws", service, operation, *args, "--region", REGION, "--output", "json",
         "--no-cli-pager", *pagination],
        capture_output=True, text=True, timeout=30, check=False,
        env={**os.environ, "AWS_MAX_ATTEMPTS": "1", "AWS_PAGER": ""},
    )
    if result.returncode:
        match = re.search(r"An error occurred \(([A-Za-z0-9.]+)\)", result.stderr)
        raise AwsFailure(match.group(1) if match else None)
    return json.loads(result.stdout)


def eip_selector(value):
    if re.fullmatch(r"eipalloc-[a-f0-9]{8,17}", value):
        return "--allocation-ids", "InvalidAllocationID.NotFound"
    require(str(ipaddress.IPv4Address(value)) == value, "Expected a canonical CloudFormation IPv4 identifier")
    return "--public-ips", "InvalidAddress.NotFound"


def unique_keys(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs), "Duplicate JSON key")
    return obj


def verify(ids, expected_stack, aws=read_aws):
    require(isinstance(ids, dict) and set(ids) == {"stackArn", "vpc", "nat", "eip", "database", "secretArn"}
            and all(isinstance(value, str) for value in ids.values())
            and re.fullmatch(STACK_PATTERN, expected_stack) and ids["stackArn"] == expected_stack
            and ids["database"] == DB and re.fullmatch(r"vpc-[a-f0-9]{8,17}", ids["vpc"])
            and re.fullmatch(r"nat-[a-f0-9]{8,17}", ids["nat"])
            and re.fullmatch(fr"arn:aws:secretsmanager:{REGION}:{ACCOUNT}:secret:rds!db-[A-Za-z0-9-]+", ids["secretArn"]),
            "Invalid pinned q2 closure inventory")
    eip_flag, eip_not_found = eip_selector(ids["eip"])
    require(aws("sts", "get-caller-identity")["Account"] == ACCOUNT, "Wrong AWS account")

    stack_reply = aws("cloudformation", "describe-stacks", "--stack-name", expected_stack)
    stacks = stack_reply["Stacks"]
    require(not stack_reply.get("NextToken") and len(stacks) == 1 and stacks[0]["StackId"] == expected_stack
            and stacks[0]["StackStatus"] == "DELETE_COMPLETE", "Foundation stack is not verified deleted")
    page = aws("cloudformation", "list-stack-resources", "--stack-name", expected_stack)
    rows = page["StackResourceSummaries"]
    actual = {row["LogicalResourceId"]: row for row in rows}
    expected = json.loads(TEMPLATE.read_text(encoding="utf-8"))["Resources"]
    require(not page.get("NextToken") and len(rows) == len(actual) and actual.keys() == expected.keys()
            and all(row["ResourceStatus"] == "DELETE_COMPLETE" and row["ResourceType"] == expected[name]["Type"]
                    for name, row in actual.items()), "Incomplete or nonterminal foundation resource history")
    for logical_id, key in (("Database", "database"), ("Network", "vpc"), ("Nat", "nat"), ("NatAddress", "eip")):
        require(actual[logical_id]["PhysicalResourceId"] == ids[key], f"Physical identity mismatch: {logical_id}")

    def absent(service, operation, code, args, empty_result=None):
        try:
            result = aws(service, operation, *args)
        except AwsFailure as err:
            require(err.code == code, f"Absence not proven: {operation}")
        else:
            require(empty_result is not None and result.get(empty_result) == [], f"Resource still present: {operation}")

    absent("rds", "describe-db-instances", "DBInstanceNotFound", ("--db-instance-identifier", DB))
    absent("ec2", "describe-vpcs", "InvalidVpcID.NotFound", ("--vpc-ids", ids["vpc"]))
    absent("ec2", "describe-addresses", eip_not_found, (eip_flag, ids["eip"]), "Addresses")
    try:
        nat_page = aws("ec2", "describe-nat-gateways", "--nat-gateway-ids", ids["nat"])
    except AwsFailure as err:
        require(err.code in ("NatGatewayNotFound", "InvalidNatGatewayID.NotFound"), "NAT absence not proven")
    else:
        gateways = nat_page["NatGateways"]
        require(not nat_page.get("NextToken") and (gateways == [] or len(gateways) == 1
                and gateways[0]["NatGatewayId"] == ids["nat"] and gateways[0]["State"] == "deleted"),
                "NAT gateway is not terminal")
    absent("secretsmanager", "describe-secret", "ResourceNotFoundException", ("--secret-id", ids["secretArn"]))
    return {"status": "Q2_FOUNDATION_CLOSURE_VERIFIED", "account": ACCOUNT, "region": REGION,
            "stackArn": expected_stack, "elasticIpIdentifierType": eip_flag,
            "verifiedGone": ["private RDS instance", "VPC", "NAT gateway", "Elastic IP", "RDS-managed password secret"],
            "doesNotVerify": ["worker, CloudShell, S3 or billing"]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("inventory", type=Path)
    parser.add_argument("sha256")
    parser.add_argument("expected_stack_arn")
    args = parser.parse_args()
    try:
        require(args.inventory.is_file() and not args.inventory.is_symlink(), "Expected a regular inventory file")
        with args.inventory.open("rb") as stream:
            raw = stream.read(8193)
        require(len(raw) <= 8192 and hashlib.sha256(raw).hexdigest() == args.sha256, "Inventory size or digest mismatch")
        inventory = json.loads(raw, object_pairs_hook=unique_keys)
        print(json.dumps(verify(inventory, args.expected_stack_arn)))
    except (OSError, RuntimeError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as err:
        parser.exit(1, f"Foundation closure unverified: {err}\n")


if __name__ == "__main__":
    main()
