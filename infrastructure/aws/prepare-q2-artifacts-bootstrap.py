"""Prepare the first, bucket-only q2 change-set review bundle. No AWS API calls."""

import argparse
import hashlib
from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path
import re


def sibling(name):
    spec = spec_from_file_location(name, Path(__file__).with_name(name + ".py"))
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


inventory = sibling("inspect-q2-qualification-handoff")
operator = sibling("prepare-q2-operator-policy")
ACCOUNT, REGION, RUN, CHAIN, _ = inventory.TARGET
STACK = operator.STACKS["artifacts"]
TEMPLATE = inventory.PREFIX + "artifacts.json"
BUCKET = f"orio-autonomous-qualification-artifacts-{ACCOUNT}-{RUN}"
SERVICE_ROLE = f"arn:aws:iam::{ACCOUNT}:role/orio-q2-cfn-artifacts"
BUCKET_ARN = f"arn:aws:s3:::{BUCKET}"


def service_role_draft():
    trust = {"Version": "2012-10-17", "Statement": [{
        "Effect": "Allow", "Principal": {"Service": "cloudformation.amazonaws.com"}, "Action": "sts:AssumeRole",
        "Condition": {"StringEquals": {"aws:SourceAccount": ACCOUNT},
                      "ArnLike": {"aws:SourceArn": operator.CFN + "stack/" + STACK + "/*"}},
    }]}
    role_policy = {"Version": "2012-10-17", "Statement": [
        {"Sid": "CreateOnlyTheQ2Bucket", "Effect": "Allow", "Action": "s3:CreateBucket", "Resource": BUCKET_ARN,
         "Condition": {"StringEquals": {"aws:RequestedRegion": REGION}}},
        {"Sid": "OnlyOwnedQ2BucketLifecycle", "Effect": "Allow", "Resource": BUCKET_ARN, "Action": [
            "s3:GetBucketLocation", "s3:ListBucket", "s3:DeleteBucket",
            "s3:GetBucketOwnershipControls", "s3:PutBucketOwnershipControls",
            "s3:GetBucketPublicAccessBlock", "s3:PutBucketPublicAccessBlock",
            "s3:GetEncryptionConfiguration", "s3:PutEncryptionConfiguration",
            "s3:GetBucketVersioning", "s3:PutBucketVersioning",
            "s3:GetBucketPolicy", "s3:PutBucketPolicy", "s3:DeleteBucketPolicy",
         ], "Condition": {"StringEquals": {"aws:RequestedRegion": REGION, "s3:ResourceAccount": ACCOUNT}}},
    ]}
    return {"arn": SERVICE_ROLE, "trustDraft": trust, "inlinePolicyDraft": role_policy}


def packet(path, digest, nonce):
    inventory.require(isinstance(nonce, str) and re.fullmatch(r"[0-9a-f]{16}", nonce), "Provide a fresh 16 lowercase-hex review identifier")
    report = inventory.inspect_handoff(path, digest)
    handoff = inventory.object_json(inventory.read_pinned(path, digest, 65_536))
    source = handoff["artifacts"]["source"]
    files = inventory.inspect_archive(inventory.artifact(path.parent, source, 8_000_000), 2_000, 16_000_000)
    template = files[TEMPLATE]
    template_sha = hashlib.sha256(template).hexdigest()
    inventory.require(template_sha == source["templates"][TEMPLATE], "Artifact template changed")
    data = inventory.object_json(template)
    resources = data["Resources"]
    inventory.require("Transform" not in data and set(resources) == {"Artifacts", "TransportPolicy"}
                      and all(item["Condition"] == "Target" for item in resources.values())
                      and data["Conditions"] == {"Target": {"Fn::And": [
                          {"Fn::Equals": [{"Ref": "AWS::AccountId"}, ACCOUNT]},
                          {"Fn::Equals": [{"Ref": "AWS::Region"}, REGION]},
                      ]}}, "Unrecognized q2 artifact stack boundary")
    props = resources["Artifacts"]["Properties"]
    protection = {key: True for key in ("BlockPublicAcls", "BlockPublicPolicy", "IgnorePublicAcls", "RestrictPublicBuckets")}
    inventory.require(set(props) == {"BucketName", "OwnershipControls", "PublicAccessBlockConfiguration", "BucketEncryption", "VersioningConfiguration"}
                      and props["BucketName"] == {"Fn::Sub": f"orio-autonomous-qualification-artifacts-{ACCOUNT}-${{RunId}}"}
                      and props["OwnershipControls"] == {"Rules": [{"ObjectOwnership": "BucketOwnerEnforced"}]}
                      and props["PublicAccessBlockConfiguration"] == protection
                      and props["VersioningConfiguration"] == {"Status": "Enabled"}
                      and props["BucketEncryption"] == {"ServerSideEncryptionConfiguration": [
                          {"ServerSideEncryptionByDefault": {"SSEAlgorithm": "AES256"}}
                      ]}, "Artifact bucket controls differ")
    policy = resources["TransportPolicy"]["Properties"]
    inventory.require(policy == {"Bucket": {"Ref": "Artifacts"}, "PolicyDocument": {
        "Version": "2012-10-17", "Statement": [{
            "Sid": "RequireTLS", "Effect": "Deny", "Principal": "*", "Action": "s3:*",
            "Resource": [{"Fn::GetAtt": ["Artifacts", "Arn"]}, {"Fn::Sub": "${Artifacts.Arn}/*"}],
            "Condition": {"Bool": {"aws:SecureTransport": "false"}},
        }]
    }}, "Artifact bucket policy is not the reviewed TLS-only deny")

    role = service_role_draft()
    return {"status": "UNAPPLIED_Q2_ARTIFACT_CHANGE_SET_PACKET", "account": ACCOUNT, "region": REGION,
            "baseChainId": CHAIN, "handoffSha256": report["handoffSha256"], "templateSha256": template_sha,
            "bucket": BUCKET, "serviceRole": role,
            "changeSetDraft": {"StackName": STACK, "ChangeSetName": "orio-q2-artifacts-reviewed-" + nonce, "ChangeSetType": "CREATE",
                               "RoleARN": SERVICE_ROLE, "Parameters": [{"ParameterKey": "RunId", "ParameterValue": RUN}],
                               "TemplateBody": template.decode("utf-8", errors="strict")},
            "expectedResourceChanges": [{"logicalId": "Artifacts", "type": "AWS::S3::Bucket", "action": "Add"},
                                        {"logicalId": "TransportPolicy", "type": "AWS::S3::BucketPolicy", "action": "Add"}],
            "needsLiveServiceRoleConditionVerification": True, "includesObjectAccess": False, "serviceRoleCreated": False,
            "changeSetCreated": False, "approvedForExecution": False, "awsCalled": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("handoff", type=Path)
    parser.add_argument("handoff_sha256")
    parser.add_argument("review_nonce")
    parser.add_argument("new_report", type=Path)
    args = parser.parse_args()
    try:
        result = packet(args.handoff, args.handoff_sha256, args.review_nonce)
        with args.new_report.open("x", encoding="utf-8") as report:
            report.write(json.dumps(result, indent=2) + "\n")
    except (ValueError, OSError, KeyError, TypeError) as error:
        parser.exit(1, f"No q2 artifact review packet written: {error}\n")


if __name__ == "__main__":
    main()
