"""Verify AWS metadata and print CloudFormation parameters for the private RPC pair."""
import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import runpy
import subprocess


ECR = runpy.run_path(str(Path(__file__).with_name("verify-base-rpc-ecr-image.py")))
FOUNDATION = ECR["foundation"]
ACCOUNT, REGION = ECR["ACCOUNT"], ECR["REGION"]
CF_PREFIX, UUID = FOUNDATION["CF_PREFIX"], FOUNDATION["UUID"]
require = ECR["require"]
PROVIDERS = {
    "primary": "base-mainnet.g.alchemy.com",
    "secondary": "base-mainnet.infura.io",
}
FIREWALL_PREFIX = f"arn:aws:network-firewall:{REGION}:{ACCOUNT}"


def verify_firewall_policy(aws, physical):
    policy_name = "orio-base-rpc-filtered-egress"
    policy_arn = f"{FIREWALL_PREFIX}:firewall-policy/{policy_name}"
    group_name = "orio-base-rpc-provider-tls"
    group_arn = f"{FIREWALL_PREFIX}:stateful-rulegroup/{group_name}"
    require(physical["InspectionPolicy"] in {policy_name, policy_arn}
            and physical["ProviderTls"] in {group_name, group_arn}, "Unexpected stack firewall policy or rule group")

    response = aws("network-firewall", "describe-firewall-policy", "--firewall-policy-arn", policy_arn)
    metadata, policy = response["FirewallPolicyResponse"], response["FirewallPolicy"]
    refs = policy["StatefulRuleGroupReferences"]
    engine = policy["StatefulEngineOptions"]
    require(metadata["FirewallPolicyArn"] == policy_arn and metadata["FirewallPolicyStatus"] == "ACTIVE"
            and policy["StatelessDefaultActions"] == ["aws:forward_to_sfe"]
            and policy["StatelessFragmentDefaultActions"] == ["aws:drop"]
            and not policy.get("StatelessRuleGroupReferences")
            and policy["StatefulDefaultActions"] == ["aws:drop_established_app_layer"]
            and engine["RuleOrder"] == "STRICT_ORDER" and engine.get("StreamExceptionPolicy", "DROP") == "DROP"
            and len(refs) == 1 and refs[0]["ResourceArn"] == group_arn and refs[0]["Priority"] == 10
            and not refs[0].get("Override"),
            "The live firewall policy differs from the reviewed strict default-deny policy")

    response = aws("network-firewall", "describe-rule-group", "--rule-group-arn", group_arn, "--type", "STATEFUL")
    metadata, group = response["RuleGroupResponse"], response["RuleGroup"]
    rules = group["RulesSource"]
    domains = rules["RulesSourceList"]
    require(metadata["RuleGroupArn"] == group_arn and metadata["RuleGroupStatus"] == "ACTIVE"
            and group["StatefulRuleOptions"]["RuleOrder"] == "STRICT_ORDER"
            and all(not value for key, value in rules.items() if key != "RulesSourceList")
            and not group.get("RuleVariables") and not group.get("ReferenceSets")
            and domains["GeneratedRulesType"] == "ALLOWLIST" and domains["TargetTypes"] == ["TLS_SNI"]
            and sorted(domains["Targets"]) == sorted(PROVIDERS.values()),
            "The live firewall rules must allow only the two reviewed provider TLS names")
    return policy_arn


def verify_egress(aws, stack_arn):
    stack, = aws("cloudformation", "describe-stacks", "--stack-name", stack_arn)["Stacks"]
    require(stack["StackId"] == stack_arn and stack["StackStatus"] in FOUNDATION["LIFECYCLE_COMPLETE"],
            "The reviewed egress stack is not ready")
    parameters = {item["ParameterKey"]: item["ParameterValue"] for item in stack["Parameters"]}
    require(all(parameters[f"{slot.title()}ProviderHostname"] == provider for slot, provider in PROVIDERS.items()),
            "The egress stack provider hostnames differ from the gateway pair")
    outputs = {item["OutputKey"]: item["OutputValue"] for item in stack["Outputs"]}
    vpc = outputs["EgressVpc"]
    subnet_ids = outputs["InspectedPrivateSubnets"].split(",")
    require(re.fullmatch(r"vpc-[a-f0-9]{17}", vpc) and len(set(subnet_ids)) == len(subnet_ids) == 2
            and all(re.fullmatch(r"subnet-[a-f0-9]{17}", subnet) for subnet in subnet_ids),
            "The egress stack does not identify one VPC and two distinct compute subnets")
    resources = aws("cloudformation", "list-stack-resources", "--stack-name", stack_arn)
    physical = {item["LogicalResourceId"]: item["PhysicalResourceId"]
                for item in resources["StackResourceSummaries"] if "PhysicalResourceId" in item}
    require(not resources.get("NextToken") and physical["Network"] == vpc
            and [physical["ComputeA"], physical["ComputeB"]] == subnet_ids,
            "The egress stack outputs differ from its network resources")
    response = aws("ec2", "describe-subnets", "--subnet-ids", *subnet_ids)
    subnets = {item["SubnetId"]: item for item in response["Subnets"]}
    require(set(subnets) == set(subnet_ids)
            and len({item["AvailabilityZoneId"] for item in subnets.values()}) == 2
            and all(item["OwnerId"] == ACCOUNT and item["VpcId"] == vpc
                    and item["State"] == "available" and item["MapPublicIpOnLaunch"] is False
                    and not item.get("Ipv6CidrBlockAssociationSet") for item in subnets.values()),
            "The two private IPv4 compute subnets must belong to the target VPC in distinct zones")
    policy_arn = verify_firewall_policy(aws, physical)
    for slot, subnet_id in zip("AB", subnet_ids):
        zone = subnets[subnet_id]["AvailabilityZone"]
        firewall_name = f"orio-base-rpc-egress-{slot.lower()}"
        firewall_arn = f"{FIREWALL_PREFIX}:firewall/{firewall_name}"
        require(physical[f"Firewall{slot}"] in {firewall_name, firewall_arn}, f"Unexpected stack firewall {slot}")
        response = aws("network-firewall", "describe-firewall", "--firewall-arn", firewall_arn)
        firewall, status = response["Firewall"], response["FirewallStatus"]
        attachment = status["SyncStates"][zone]["Attachment"]
        endpoint = attachment["EndpointId"]
        require(firewall["FirewallArn"] == firewall_arn and firewall["VpcId"] == vpc
                and firewall["FirewallPolicyArn"] == policy_arn
                and status["Status"] == "READY" and status["ConfigurationSyncStateSummary"] == "IN_SYNC"
                and attachment["Status"] == "READY" and attachment["SubnetId"] == physical[f"Inspection{slot}"]
                and re.fullmatch(r"vpce-[a-f0-9]{17}", endpoint),
                f"Firewall {slot} is not ready in the expected VPC and zone")
        routes = aws("ec2", "describe-route-tables", "--filters", f"Name=association.subnet-id,Values={subnet_id}")
        table, = routes["RouteTables"]
        defaults = [route for route in table["Routes"] if route.get("DestinationCidrBlock") == "0.0.0.0/0"]
        require(table["VpcId"] == vpc and table["RouteTableId"] == physical[f"ComputeRoutes{slot}"]
                and len(defaults) == 1 and defaults[0]["State"] == "active"
                and (defaults[0].get("VpcEndpointId") or defaults[0].get("GatewayId")) == endpoint,
                f"Compute subnet {slot} does not route its IPv4 default to its stack firewall endpoint")
    return vpc, subnet_ids


def verify_provider(aws, slot, certificate_arn, now):
    hostname = f"base-rpc-{slot}.orio.io"
    cert = aws("acm", "describe-certificate", "--certificate-arn", certificate_arn)["Certificate"]
    require(cert["CertificateArn"] == certificate_arn and cert["DomainName"] == hostname
            and cert["SubjectAlternativeNames"] == [hostname] and cert["Type"] == "AMAZON_ISSUED"
            and cert["Status"] == "ISSUED" and cert["Options"].get("Export", "DISABLED") == "DISABLED"
            and datetime.fromisoformat(cert["NotBefore"].replace("Z", "+00:00")) <= now
            < datetime.fromisoformat(cert["NotAfter"].replace("Z", "+00:00")),
            f"The {slot} listener needs its issued and current non-exportable ACM certificate")

    name = f"orio/base-rpc/{slot}"
    secret = aws("secretsmanager", "describe-secret", "--secret-id", name)
    arn = re.fullmatch(rf"arn:aws:secretsmanager:{REGION}:{ACCOUNT}:secret:{name}-([A-Za-z0-9]{{6}})",
                       secret["ARN"])
    current = [stages for stages in secret["VersionIdsToStages"].values() if "AWSCURRENT" in stages]
    require(secret["Name"] == name and arn and not secret.get("DeletedDate")
            and secret.get("KmsKeyId") in (None, "alias/aws/secretsmanager") and len(current) == 1,
            f"The {slot} secret must have the exact slot name and a current AWS-managed version")
    return arn[1]


def verify_gateway_inputs(stack_arn, certificates, reviewed_image, image_sha, aws=FOUNDATION["aws_read"]):
    require(re.fullmatch(rf"{CF_PREFIX}:stack/orio-base-rpc-egress/{UUID}", stack_arn),
            "Expected the exact ORIO egress stack ARN")
    require(set(certificates) == set(PROVIDERS) and len(set(certificates.values())) == 2
            and all(re.fullmatch(rf"arn:aws:acm:{REGION}:{ACCOUNT}:certificate/{UUID}", arn)
                    for arn in certificates.values()), "Expected two distinct target-account ACM ARNs")
    image = ECR["verify_gateway_image"](reviewed_image, image_sha, aws)
    now = datetime.now(timezone.utc)
    vpc, subnet_ids = verify_egress(aws, stack_arn)
    gateways = {}
    for slot, provider in PROVIDERS.items():
        suffix = verify_provider(aws, slot, certificates[slot], now)
        params = {
            "Gateway": slot, "EgressVpc": vpc, "InspectedPrivateSubnets": ",".join(subnet_ids),
            "CertificateArn": certificates[slot], "ImageSha256": image["gatewayTemplateParameter"],
            "ProviderHostname": provider, "ProviderSecretSuffix": suffix, "ProviderUsesBearer": "false",
            "WalletHistory": "enabled",
        }
        gateways[slot] = [{"ParameterKey": key, "ParameterValue": value} for key, value in params.items()]
    return {
        "status": "BASE_RPC_GATEWAY_INPUT_METADATA_MATCHED", "observedAt": now.isoformat(),
        "account": ACCOUNT, "region": REGION, "egressStackArn": stack_arn,
        "imageReviewSha256": image_sha, "imageReference": image["imageReference"],
        "parameters": gateways, "providerCredentialContentsVerified": False,
        "runtimeRoutingVerified": False, "financialExecutionEnabled": False,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("egress_stack_arn")
    parser.add_argument("primary_certificate_arn")
    parser.add_argument("secondary_certificate_arn")
    parser.add_argument("image_review", type=Path)
    parser.add_argument("image_review_sha256")
    args = parser.parse_args()
    try:
        with args.image_review.open("rb") as file:
            data = file.read(32769)
        certificates = {"primary": args.primary_certificate_arn, "secondary": args.secondary_certificate_arn}
        print(json.dumps(verify_gateway_inputs(args.egress_stack_arn, certificates, data, args.image_review_sha256)))
    except (AttributeError, KeyError, TypeError, ValueError, OSError, subprocess.SubprocessError):
        parser.exit(1, "Gateway inputs were not verified. Check AWS access, image, egress, ACM, and secret metadata.\n")


if __name__ == "__main__":
    main()
