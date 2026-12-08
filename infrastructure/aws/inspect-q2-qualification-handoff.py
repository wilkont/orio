"""Inspect an exact, locally archived ORIO Base Sepolia package. No AWS API calls."""

import argparse
import base64
from collections import Counter
import hashlib
from io import BytesIO
import json
from pathlib import Path, PurePosixPath
import re
import stat
import zipfile


TARGET = ("720232346199", "us-east-1", "q2", "84532", "orio-autonomous-import-q2")
PREFIX = "infrastructure/aws/autonomous-import-qualification-"
TEMPLATES = {f"{PREFIX}{part}.json": part for part in ("artifacts", "foundation", "worker")}
RESOURCE_TYPES = {
    "artifacts": {"AWS::S3::Bucket", "AWS::S3::BucketPolicy"},
    "foundation": {
        "AWS::EC2::VPC", "AWS::EC2::InternetGateway", "AWS::EC2::VPCGatewayAttachment", "AWS::EC2::Subnet",
        "AWS::EC2::RouteTable", "AWS::EC2::SubnetRouteTableAssociation", "AWS::EC2::Route", "AWS::EC2::EIP",
        "AWS::EC2::NatGateway", "AWS::EC2::SecurityGroup", "AWS::RDS::DBSubnetGroup",
        "AWS::RDS::DBParameterGroup", "AWS::RDS::DBInstance",
    },
    "worker": {"AWS::Logs::LogGroup", "AWS::IAM::Role", "AWS::Lambda::Function"},
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def read_pinned(path, pin, limit):
    require(isinstance(pin, str) and re.fullmatch(r"[0-9a-f]{64}", pin), "Expected an exact lowercase SHA-256 pin")
    require(path.is_file() and not path.is_symlink(), "Expected a regular local artifact file")
    with path.open("rb") as handle:
        data = handle.read(limit + 1)
    require(0 < len(data) <= limit and hashlib.sha256(data).hexdigest() == pin, "Artifact differs from pinned bytes or size limit")
    return data


def artifact(root, item, limit):
    name = item["file"]
    require(isinstance(name, str) and re.fullmatch(r"[A-Za-z0-9._-]+", name) and name not in (".", ".."),
            "Artifact must be a single local filename")
    return read_pinned(root / name, item["sha256"], limit)


def unique_pairs(pairs):
    data = {}
    for key, value in pairs:
        require(key not in data, "Duplicate JSON key in pinned artifact")
        data[key] = value
    return data


def object_json(raw):
    parsed = json.loads(raw, object_pairs_hook=unique_pairs)
    require(isinstance(parsed, dict), "Expected a JSON object")
    return parsed


def inspect_archive(data, max_entries, max_bytes):
    with zipfile.ZipFile(BytesIO(data)) as archive:
        entries = archive.infolist()
        require(0 < len(entries) <= max_entries and sum(i.file_size for i in entries) <= max_bytes, "Archive exceeds inspection bounds")
        files, seen = {}, set()
        for entry in entries:
            name, mode = entry.filename, entry.external_attr >> 16
            path = PurePosixPath(name)
            require(name == entry.orig_filename and not path.is_absolute() and not set(path.parts) & {"..", "."}
                    and (path.as_posix() + ("/" if entry.is_dir() else "")) == name
                    and not any(c in name for c in ("\\", ":")) and name.rstrip("/").casefold() not in seen
                    and not stat.S_ISLNK(mode) and not entry.flag_bits & 1, "Unsafe, encrypted or duplicate archive member")
            seen.add(name.rstrip("/").casefold())
            if not entry.is_dir():
                files[name] = archive.read(entry)  # CRC checked; no files are extracted or executed.
        return files


def inspect_handoff(path, pin):
    handoff = object_json(read_pinned(path, pin, 65_536))
    require(tuple(handoff.get(k) for k in ("account", "region", "runId", "chainId", "function")) == TARGET
            and handoff.get("status") == "READY_FOR_SEPARATE_APPROVAL_NOT_DEPLOYED"
            and type(handoff.get("startConcurrency")) is int and handoff["startConcurrency"] == 0
            and handoff.get("signingEnabled") is False and handoff.get("deployed") is False
            and "approvedWindow" in handoff and handoff["approvedWindow"] is None, "Not the archived paused q2 testnet handoff")
    art = handoff["artifacts"]
    workers = inspect_archive(artifact(path.parent, art["worker"], 16_000_000), 10_000, 32_000_000)
    source = inspect_archive(artifact(path.parent, art["source"], 8_000_000), 2_000, 16_000_000)
    require("src/autonomous-import-lambda-entry.js" in workers and "config/rds-ca.pem" in workers,
            "Worker archive lacks Lambda entry point or TLS trust file")
    require(art["worker"]["s3Key"] == "autonomous-import/" + art["worker"]["sha256"] + ".zip"
            and base64.b64encode(bytes.fromhex(art["worker"]["sha256"])).decode() == art["worker"]["lambdaCodeSha256"],
            "Lambda/S3 digest encodings differ from archive pin")
    require(art["source"]["entries"] == len(source) and set(art["source"]["templates"]) == set(TEMPLATES),
            "Source file count or template inventory differs")
    for label in ("publicReceiptEvidence", "independentReadOnlySql"):
        artifact(path.parent, art[label], 1_000_000)
    inventory, templates = {}, {}
    for name, kind in TEMPLATES.items():
        raw = source[name]
        require(hashlib.sha256(raw).hexdigest() == art["source"]["templates"][name], "Template differs from its archived pin")
        template = object_json(raw)
        counts = Counter(value["Type"] for value in template["Resources"].values())
        require(set(counts) == RESOURCE_TYPES[kind], "Template is outside the q2 resource envelope")
        templates[kind], inventory[kind] = template, dict(sorted(counts.items()))
    db = templates["foundation"]["Resources"]["Database"]
    lambda_props = templates["worker"]["Resources"]["Worker"]["Properties"]
    require(db["Properties"]["StorageEncrypted"] is True and db["Properties"]["PubliclyAccessible"] is False
            and db["DeletionPolicy"] == "Delete" and db["UpdateReplacePolicy"] == "Delete"
            and inventory["foundation"]["AWS::EC2::NatGateway"] == inventory["foundation"]["AWS::EC2::EIP"] == 1,
            "Database privacy or cleanup assumptions changed")
    require(templates["worker"]["Parameters"]["Concurrency"]["Default"] == 0
            and lambda_props["ReservedConcurrentExecutions"] == {"Ref": "Concurrency"}
            and lambda_props["Code"].get("S3ObjectVersion") == {"Ref": "CodeVersion"}, "Worker no longer starts paused with versioned code")
    role = templates["worker"]["Resources"]["Role"]["Properties"]
    policies = role["Policies"]
    require(not role.get("ManagedPolicyArns") and len(policies) == 1 and role["AssumeRolePolicyDocument"]["Statement"] == [
        {"Effect": "Allow", "Principal": {"Service": "lambda.amazonaws.com"}, "Action": "sts:AssumeRole"}
    ], "Unexpected worker trust or policy attachment")
    allowed = {}
    for rule in policies[0]["PolicyDocument"]["Statement"]:
        if rule["Effect"] == "Allow":
            for action in rule["Action"] if isinstance(rule["Action"], list) else [rule["Action"]]:
                require(action not in allowed, "Duplicate worker allow action")
                allowed[action] = rule["Resource"]
    require(set(allowed) == {"rds-db:connect", "logs:CreateLogStream", "logs:PutLogEvents", "ec2:CreateNetworkInterface",
                            "ec2:DescribeNetworkInterfaces", "ec2:DescribeSubnets", "ec2:DeleteNetworkInterface",
                            "ec2:AssignPrivateIpAddresses", "ec2:UnassignPrivateIpAddresses"}
            and allowed["rds-db:connect"] == {"Fn::Sub": "arn:aws:rds-db:us-east-1:720232346199:dbuser:${DatabaseId}/orio_autonomous_worker"},
            "Worker allow policy exceeds the exact isolated DB/log/ENI scope")
    log_scope = {"Fn::Sub": "arn:aws:logs:us-east-1:720232346199:log-group:/aws/lambda/orio-autonomous-import-${RunId}:log-stream:*"}
    require(all(allowed[key] == log_scope for key in ("logs:CreateLogStream", "logs:PutLogEvents")),
            "Worker log policy is not scoped to the q2 function")
    return {
        "status": "LOCAL_Q2_PACKAGE_VERIFIED_NOT_AUTHORIZED", "account": TARGET[0], "region": TARGET[1],
        "runId": TARGET[2], "chainId": TARGET[3], "handoffSha256": pin,
        "sourceCommit": handoff["sourceCommit"], "sourceFiles": len(source), "workerFiles": len(workers),
        "resources": inventory, "codeObjectKey": art["worker"]["s3Key"],
        "principalReview": {
            "operator": "Existing non-root time-limited session; stack review, approved lifecycle and evidence readback only",
            "stackRole": "Separate scoped CloudFormation role if used; only the three disposable stacks and their resources",
            "maintenance": "Only the isolated q2 environment and its generated database secret, not original RDS",
            "worker": "Lambda role scoped to exact qualification DB user and logs; no KMS signing, secrets or production DB access",
            "cleanup": "Verify worker paused and removed, artifact versions removed, and RDS, NAT and EIP removed before closing window",
        },
        "iamPermissionsVerified": False, "costWindowApproved": False, "awsCalled": False, "deployed": False, "signingEnabled": False,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("handoff", type=Path)
    parser.add_argument("handoff_sha256")
    parser.add_argument("new_report", type=Path)
    args = parser.parse_args()
    try:
        result = inspect_handoff(args.handoff, args.handoff_sha256)
        with args.new_report.open("x", encoding="utf-8") as report:
            report.write(json.dumps(result, indent=2) + "\n")
    except (ValueError, OSError, KeyError, TypeError, zipfile.BadZipFile) as error:
        parser.exit(1, f"No q2 report written: {error}\n")


if __name__ == "__main__":
    main()
