"""Build a time-limited operator policy for exact, separately prepared q2 change sets. Never applies IAM changes."""

import argparse
from datetime import datetime, timedelta
import hashlib
import json
from pathlib import Path
import re


ACCOUNT = "720232346199"
REGION = "us-east-1"
CFN = f"arn:aws:cloudformation:{REGION}:{ACCOUNT}:"
ROLE = f"arn:aws:iam::{ACCOUNT}:role/orio-q2-deployer"
WORKER = f"arn:aws:lambda:{REGION}:{ACCOUNT}:function:orio-autonomous-import-q2"
LOGS = f"arn:aws:logs:{REGION}:{ACCOUNT}:log-group:/aws/lambda/orio-autonomous-import-q2"
STACKS = {kind: f"orio-autonomous-qualification-q2-{kind}" for kind in ("artifacts", "foundation", "worker")}
UUID = r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"


def require(ok, message):
    if not ok:
        raise ValueError(message)


def stamp(text):
    require(isinstance(text, str) and re.fullmatch(r"20[0-9]{2}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z", text),
            "Use an exact UTC window YYYY-MM-DDTHH:MM:SSZ")
    return datetime.strptime(text, "%Y-%m-%dT%H:%M:%SZ")


def draft(config, pin):
    require(isinstance(config, dict) and set(config) == {"version", "notBefore", "expiresAt", "reviewed", "invokeWorker"}
            and type(config["version"]) is int and config["version"] == 1 and type(config["invokeWorker"]) is bool,
            "Invalid q2 operator policy descriptor")
    start, end = stamp(config["notBefore"]), stamp(config["expiresAt"])
    require(timedelta(0) < end - start <= timedelta(hours=24), "The approved policy window cannot exceed 24 hours")
    window = {"DateGreaterThanEquals": {"aws:CurrentTime": config["notBefore"]},
              "DateLessThan": {"aws:CurrentTime": config["expiresAt"]}}
    scoped = {**window, "StringEquals": {"aws:RequestedRegion": REGION}}
    def allow(sid, actions, resource, cond):
        return {"Sid": sid, "Effect": "Allow", "Action": actions, "Resource": resource, "Condition": cond}

    bindings = config["reviewed"]
    require(isinstance(bindings, list) and len(bindings) <= len(STACKS), "Specify at most one current reviewed change set per phase")
    statements, dispatch, seen = [], [], set()
    for item in bindings:
        require(isinstance(item, dict) and set(item) == {"phase", "stackArn", "changeSetArn"}, "Change-set review entry is incomplete")
        phase, stack, changes = item["phase"], item["stackArn"], item["changeSetArn"]
        require(isinstance(phase, str) and phase in STACKS and phase not in seen and isinstance(stack, str)
                and re.fullmatch(re.escape(CFN + "stack/" + STACKS[phase] + "/") + UUID, stack)
                and isinstance(changes, str), "Wrong q2 stack, account, region or phase")
        match = re.fullmatch(re.escape(CFN + "changeSet/") + rf"(orio-q2-{phase}-reviewed-[a-f0-9]{{16}})/{UUID}", changes)
        require(match is not None, "Use an exact reviewed q2 change-set ARN and distinct review name")
        seen.add(phase)
        conditions = {**scoped, "StringEquals": {**scoped["StringEquals"], "cloudformation:ChangeSetName": match[1]}}
        statements.append(allow(phase.title() + "ChangeSet", ["cloudformation:DescribeChangeSet", "cloudformation:ExecuteChangeSet"],
                                stack, conditions))
        statements.append(allow(phase.title() + "StackStatus", ["cloudformation:DescribeStacks", "cloudformation:DescribeStackEvents",
                                                                "cloudformation:ListStackResources"], stack, scoped))
        dispatch.append({"phase": phase, "stackArn": stack, "changeSetArn": changes, "iamFilterUsesNameNotChangeSetUuid": True})
    if config["invokeWorker"]:
        statements.extend([
            allow("ExactQ2Worker", ["lambda:GetFunctionConcurrency", "lambda:InvokeFunction"], WORKER, scoped),
            allow("ExactQ2Streams", ["logs:DescribeLogStreams"], LOGS + ":*", scoped),
            allow("ExactQ2LogEvents", ["logs:GetLogEvents"], LOGS + ":log-stream:*", scoped),
        ])
    require(statements, "No access requested; leave the role empty")
    policy = {"Version": "2012-10-17", "Statement": statements}
    require(len(json.dumps(policy, separators=(",", ":"))) <= 10_240, "Inline role policy exceeds local size limit")
    return {"status": "UNAPPLIED_Q2_ROLE_POLICY_DRAFT", "roleArn": ROLE, "parametersSha256": pin,
            "roleInlinePolicy": policy, "reviewedChangeSets": dispatch,
            "budgetApprovedByPolicy": False, "effectiveIamVerified": False, "policyAttached": False,
            "mustRecheckExactArnBeforeExecute": True, "requiresSeparateArtifactMaintenanceAndCleanupPrincipal": True}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("descriptor", type=Path)
    parser.add_argument("descriptor_sha256")
    parser.add_argument("new_report", type=Path)
    args = parser.parse_args()
    try:
        with args.descriptor.open("rb") as handle:
            data = handle.read(65_537)
        require(len(data) <= 65_536 and hashlib.sha256(data).hexdigest() == args.descriptor_sha256, "Descriptor differs from independent pin")
        def pairs(items):
            result = {}
            for k, v in items:
                require(k not in result, "Duplicate descriptor key")
                result[k] = v
            return result
        result = draft(json.loads(data, object_pairs_hook=pairs), args.descriptor_sha256)
        with args.new_report.open("x", encoding="utf-8") as report:
            report.write(json.dumps(result, indent=2) + "\n")
    except (OSError, ValueError, KeyError, TypeError) as error:
        parser.exit(1, f"No q2 policy written: {error}\n")


if __name__ == "__main__":
    main()
