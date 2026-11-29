"""Compare pinned archived IAM readbacks with the fixed q2 service-role definition. No AWS calls."""

import argparse
from pathlib import Path
import re
import json

# Reuse the same pinned JSON reader and canonical comparison as the change-set verifier.
from importlib.util import module_from_spec, spec_from_file_location

spec = spec_from_file_location("q2_review", Path(__file__).with_name("review-q2-artifact-change-set.py"))
change_set = module_from_spec(spec)
spec.loader.exec_module(change_set)
bootstrap = change_set.bootstrap
ROLE_NAME = "orio-q2-cfn-artifacts"
POLICY_NAME = "orio-q2-artifact-bucket"
require = change_set.require
canonical = change_set.canonical


def compare(data, evidence_sha256):
    require(set(data) == {"identity", "role", "attached", "inlineNames", "inlinePolicy"},
            "Incomplete or unknown observation set")
    identity = data["identity"]
    account = bootstrap.ACCOUNT
    require(identity.get("Account") == account and isinstance(identity.get("Arn"), str)
            and re.fullmatch(r"arn:aws:(iam|sts)::" + account + r":[^\s]+", identity["Arn"]),
            "Observation identity is outside the target account")

    role = data["role"]["Role"]
    expected = bootstrap.service_role_draft()
    require(role.get("Arn") == expected["arn"] and role.get("RoleName") == ROLE_NAME and role.get("Path") == "/"
            and isinstance(role.get("RoleId"), str) and re.fullmatch(r"AROA[A-Z0-9]{12,28}", role["RoleId"]),
            "Unexpected role identity")
    require("PermissionsBoundary" not in role and not role.get("Tags")
            and canonical(role["AssumeRolePolicyDocument"]) == canonical(expected["trustDraft"]),
            "Role trust, tags, or permissions boundary differs")

    attached, inline = data["attached"], data["inlineNames"]
    require(attached == {"AttachedPolicies": []} and inline == {"PolicyNames": [POLICY_NAME]},
            "Unexpected policies or incomplete (paginated) policy observations")
    policy = data["inlinePolicy"]
    require(policy.get("RoleName") == ROLE_NAME and policy.get("PolicyName") == POLICY_NAME
            and canonical(policy["PolicyDocument"]) == canonical(expected["inlinePolicyDraft"]),
            "The named inline role policy does not match the fixed bucket scope")
    return {"status": "Q2_ARTIFACT_ROLE_DOCUMENTS_MATCHED_NOT_AUTHORIZED", "account": account,
            "roleArn": role["Arn"], "roleId": role["RoleId"], "inlinePolicyName": POLICY_NAME,
            "evidenceSha256": evidence_sha256, "awsCalledByVerifier": False,
            "effectiveIamVerified": False, "changeSetExecutionRoleIndependentlyVerified": False,
            "approvedForExecution": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("evidence", type=Path)
    parser.add_argument("evidence_sha256")
    parser.add_argument("new_report", type=Path)
    args = parser.parse_args()
    try:
        evidence = change_set.decode(bootstrap.inventory.read_pinned(args.evidence, args.evidence_sha256, 128_000))
        report = compare(evidence, args.evidence_sha256)
        with args.new_report.open("x", encoding="utf-8") as output:
            output.write(json.dumps(report, indent=2) + "\n")
    except (ValueError, OSError, KeyError, TypeError, AttributeError) as error:
        parser.exit(1, f"No q2 IAM readback report written: {error}\n")


if __name__ == "__main__":
    main()
