"""Review saved, authenticated AWS readbacks against the pinned q2 artifact packet. No AWS writes."""

import argparse
import hashlib
from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path
import re


spec = spec_from_file_location("q2_bootstrap", Path(__file__).with_name("prepare-q2-artifacts-bootstrap.py"))
bootstrap = module_from_spec(spec)
spec.loader.exec_module(bootstrap)
require = bootstrap.inventory.require
decode = bootstrap.inventory.object_json
CFN = bootstrap.operator.CFN
UUID = bootstrap.operator.UUID
SCOPE = ("720232346199", "us-east-1", "84532")
TYPES = {"Artifacts": "AWS::S3::Bucket", "TransportPolicy": "AWS::S3::BucketPolicy"}


def sha(value):
    return hashlib.sha256(value).hexdigest()


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False)


def original_template(response, stage):
    body, stages = response.get("TemplateBody"), response.get("StagesAvailable")
    require(isinstance(stages, list) and stage in stages and "Original" in stages,
            "CloudFormation template stage is unavailable")
    if isinstance(body, str):
        return decode(body.encode("utf-8"))
    require(isinstance(body, dict), "CloudFormation did not return a JSON template body")
    return body


def review(packet, packet_sha256, described, original, processed, stacks):
    require(packet.get("status") == "UNAPPLIED_Q2_ARTIFACT_CHANGE_SET_PACKET"
            and tuple(packet.get(k) for k in ("account", "region", "baseChainId")) == SCOPE
            and packet.get("approvedForExecution") is False, "Packet is not the scoped q2 review draft")
    plan = packet["changeSetDraft"]
    name = plan["ChangeSetName"]
    require(plan["StackName"] == bootstrap.STACK and re.fullmatch(r"orio-q2-artifacts-reviewed-[a-f0-9]{16}", name)
            and plan["ChangeSetType"] == "CREATE" and plan["RoleARN"] == bootstrap.SERVICE_ROLE
            and plan["Parameters"] == [{"ParameterKey": "RunId", "ParameterValue": "q2"}], "Unexpected q2 packet scope")
    body = plan["TemplateBody"].encode("utf-8")
    require(sha(body) == packet["templateSha256"], "Packet template digest changed")
    original_print = canonical(decode(body))
    require(all(canonical(original_template(data, stage)) == original_print for data, stage in ((original, "Original"), (processed, "Processed"))),
            "Original or processed AWS template differs from the approved packet")
    stack_id, change_set = described.get("StackId"), described.get("ChangeSetId")
    require(isinstance(stack_id, str) and re.fullmatch(re.escape(CFN + "stack/" + bootstrap.STACK + "/") + UUID, stack_id)
            and isinstance(change_set, str) and re.fullmatch(re.escape(CFN + "changeSet/" + name + "/") + UUID, change_set)
            and (described.get("StackName"), described.get("ChangeSetName")) == (bootstrap.STACK, name), "AWS stack or change-set identity differs")
    require(described.get("Status") == "CREATE_COMPLETE" and described.get("ExecutionStatus") == "AVAILABLE"
            and described.get("IncludeNestedStacks", False) is False
            and all(not described.get(field) for field in ("NextToken", "ParentChangeSetId", "RootChangeSetId", "DeploymentMode",
                                                          "Capabilities", "NotificationARNs", "ImportExistingResources", "Tags"))
            and described.get("OnStackFailure", "ROLLBACK") in ("ROLLBACK", None), "Change set is incomplete, nested, executed, or has unexpected capabilities")
    require(described.get("Parameters") == plan["Parameters"], "AWS parameter list differs from the q2 packet")

    changes = described.get("Changes")
    require(isinstance(changes, list) and len(changes) == 2, "Expected exactly the two bucket resource additions")
    seen = set()
    for item in changes:
        change = item["ResourceChange"]
        logical = change.get("LogicalResourceId")
        require(item.get("Type") == "Resource" and logical in TYPES and logical not in seen
                and change.get("ResourceType") == TYPES[logical] and change.get("Action") == "Add"
                and all(not change.get(field) for field in ("PhysicalResourceId", "ChangeSetId"))
                and change.get("Replacement") in (None, "False"), "AWS proposed an unreviewed resource mutation")
        seen.add(logical)

    entries = stacks.get("Stacks")
    require(not stacks.get("NextToken") and isinstance(entries, list) and len(entries) == 1, "Expected the exact unexecuted stack readback")
    entry = entries[0]
    require(entry.get("StackId") == stack_id and entry.get("StackName") == bootstrap.STACK
            and entry.get("StackStatus") == "REVIEW_IN_PROGRESS" and not entry.get("DisableRollback")
            and not entry.get("EnableTerminationProtection") and not entry.get("Outputs") and not entry.get("ParentId"),
            "Stack is not the exact unexecuted q2 review placeholder")
    role = entry.get("RoleARN")
    require(role in (None, bootstrap.SERVICE_ROLE), "Observed stack service role differs from the reviewed role")
    return {"status": "Q2_ARTIFACT_READBACK_MATCHED_NOT_AUTHORIZED", "account": SCOPE[0], "region": SCOPE[1],
            "packetSha256": packet_sha256, "stackArn": stack_id, "changeSetArn": change_set,
            "templateSha256": packet["templateSha256"], "resourceAdditions": sorted(TYPES),
            "observedStackRoleArn": role, "observedStackRoleMatches": role == bootstrap.SERVICE_ROLE,
            "changeSetExecutionRoleIndependentlyVerified": False, "effectiveIamVerified": False,
            "approvedForExecution": False, "executed": False, "awsCalledByVerifier": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("packet", type=Path)
    parser.add_argument("packet_sha256")
    for name in ("described", "original", "processed", "stacks", "new_report"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    def load(file):
        with file.open("rb") as handle:
            data = handle.read(262_145)
        require(0 < len(data) <= 262_144, "AWS evidence file exceeds local parsing scope")
        return decode(data)
    try:
        plan = decode(bootstrap.inventory.read_pinned(args.packet, args.packet_sha256, 128_000))
        result = review(plan, args.packet_sha256, *(load(f) for f in (args.described, args.original, args.processed, args.stacks)))
        with args.new_report.open("x", encoding="utf-8") as report:
            report.write(json.dumps(result, indent=2) + "\n")
    except (ValueError, OSError, KeyError, TypeError) as error:
        parser.exit(1, f"No q2 AWS review report written: {error}\n")


if __name__ == "__main__":
    main()
