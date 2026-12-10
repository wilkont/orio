"""Regression tests for AWS metadata binding before gateway staging."""
from copy import deepcopy
from pathlib import Path
import runpy
import unittest
from unittest.mock import patch


PREFLIGHT = runpy.run_path(str(Path(__file__).with_name("verify-base-rpc-gateway-inputs.py")))
ACCOUNT = PREFLIGHT["ACCOUNT"]
STACK = f'{PREFLIGHT["CF_PREFIX"]}:stack/orio-base-rpc-egress/11111111-2222-3333-4444-555555555555'
VPC = "vpc-" + "1" * 17
SLOTS = ("primary", "secondary")
CERTIFICATES = {slot: f"arn:aws:acm:us-east-1:{ACCOUNT}:certificate/{letter * 8}-2222-3333-4444-555555555555"
                for slot, letter in zip(SLOTS, "ab")}


class GatewayInputsTests(unittest.TestCase):
    def setUp(self):
        self.reads = {}
        firewall_prefix = f"arn:aws:network-firewall:us-east-1:{ACCOUNT}"
        policy_name = "orio-base-rpc-filtered-egress"
        policy_arn = f"{firewall_prefix}:firewall-policy/{policy_name}"
        group_name = "orio-base-rpc-provider-tls"
        group_arn = f"{firewall_prefix}:stateful-rulegroup/{group_name}"
        self.resources = {"Network": VPC, "InspectionPolicy": policy_name, "ProviderTls": group_arn}
        self.policy = {
            "StatelessDefaultActions": ["aws:forward_to_sfe"],
            "StatelessFragmentDefaultActions": ["aws:drop"],
            "StatefulDefaultActions": ["aws:drop_established_app_layer"],
            "StatefulEngineOptions": {"RuleOrder": "STRICT_ORDER", "StreamExceptionPolicy": "DROP"},
            "StatefulRuleGroupReferences": [{"ResourceArn": group_arn, "Priority": 10}],
        }
        self.domains = {"GeneratedRulesType": "ALLOWLIST", "TargetTypes": ["TLS_SNI"],
                        "Targets": list(PREFLIGHT["PROVIDERS"].values())}
        self.add("network-firewall", "describe-firewall-policy", "--firewall-policy-arn", policy_arn, response={
            "FirewallPolicyResponse": {"FirewallPolicyArn": policy_arn, "FirewallPolicyStatus": "ACTIVE"},
            "FirewallPolicy": self.policy,
        })
        self.add("network-firewall", "describe-rule-group", "--rule-group-arn", group_arn, "--type", "STATEFUL",
                 response={"RuleGroupResponse": {"RuleGroupArn": group_arn, "RuleGroupStatus": "ACTIVE"},
                           "RuleGroup": {"RulesSource": {"RulesSourceList": self.domains},
                                         "StatefulRuleOptions": {"RuleOrder": "STRICT_ORDER"}}})
        self.subnet_ids = []
        subnets = []
        for slot, letter, suffix in zip(SLOTS, "ab", "AB"):
            subnet_id = "subnet-" + letter * 17
            inspection_id = "subnet-" + suffix.lower() * 16 + "1"
            endpoint_id = "vpce-" + letter * 17
            route_id = "rtb-" + letter * 17
            zone = "us-east-1" + letter
            firewall_name = f"orio-base-rpc-egress-{letter}"
            firewall_arn = f"{firewall_prefix}:firewall/{firewall_name}"
            self.resources.update({f"Compute{suffix}": subnet_id, f"Inspection{suffix}": inspection_id,
                                   f"Firewall{suffix}": firewall_name if slot == "primary" else firewall_arn,
                                   f"ComputeRoutes{suffix}": route_id})
            self.subnet_ids.append(subnet_id)
            subnets.append({"SubnetId": subnet_id, "VpcId": VPC, "OwnerId": ACCOUNT, "State": "available",
                            "MapPublicIpOnLaunch": False, "AvailabilityZoneId": "zone-" + letter,
                            "AvailabilityZone": zone})
            self.add("network-firewall", "describe-firewall", "--firewall-arn", firewall_arn, response={
                "Firewall": {"FirewallArn": firewall_arn, "VpcId": VPC, "FirewallPolicyArn": policy_arn},
                "FirewallStatus": {"Status": "READY", "ConfigurationSyncStateSummary": "IN_SYNC",
                                   "SyncStates": {zone: {"Attachment": {"SubnetId": inspection_id,
                                                                         "EndpointId": endpoint_id,
                                                                         "Status": "READY"}}}},
            })
            destination = "GatewayId" if slot == "primary" else "VpcEndpointId"
            self.add("ec2", "describe-route-tables", "--filters", f"Name=association.subnet-id,Values={subnet_id}",
                     response={"RouteTables": [{"VpcId": VPC, "RouteTableId": route_id, "Routes": [
                         {"DestinationCidrBlock": "0.0.0.0/0", "State": "active", destination: endpoint_id}]}]})
            hostname = f"base-rpc-{slot}.orio.io"
            self.add("acm", "describe-certificate", "--certificate-arn", CERTIFICATES[slot], response={
                "Certificate": {"CertificateArn": CERTIFICATES[slot], "DomainName": hostname,
                                "SubjectAlternativeNames": [hostname], "Type": "AMAZON_ISSUED", "Status": "ISSUED",
                                "Options": {"Export": "DISABLED"}, "NotBefore": "2020-01-01T00:00:00Z",
                                "NotAfter": "2099-01-01T00:00:00Z"},
            })
            name = f"orio/base-rpc/{slot}"
            self.add("secretsmanager", "describe-secret", "--secret-id", name,
                     response={"Name": name, "ARN": f"arn:aws:secretsmanager:us-east-1:{ACCOUNT}:secret:{name}-{letter * 6}",
                               "VersionIdsToStages": {"version": ["AWSCURRENT"]}})
        self.add("ec2", "describe-subnets", "--subnet-ids", *self.subnet_ids, response={"Subnets": subnets})
        self.add("cloudformation", "describe-stacks", "--stack-name", STACK, response={
            "Stacks": [{"StackId": STACK, "StackStatus": "CREATE_COMPLETE",
                        "Parameters": [{"ParameterKey": f"{slot.title()}ProviderHostname", "ParameterValue": host}
                                       for slot, host in PREFLIGHT["PROVIDERS"].items()], "Outputs": [
                {"OutputKey": "EgressVpc", "OutputValue": VPC},
                {"OutputKey": "InspectedPrivateSubnets", "OutputValue": ",".join(self.subnet_ids)}]}]})
        self.add("cloudformation", "list-stack-resources", "--stack-name", STACK, response={
            "StackResourceSummaries": [{"LogicalResourceId": logical, "PhysicalResourceId": physical}
                                       for logical, physical in self.resources.items()]})

    def add(self, *call, response):
        self.reads[call] = response

    def verify(self):
        image = {"gatewayTemplateParameter": "1" * 64, "imageReference": "test-image"}
        with patch.dict(PREFLIGHT["ECR"], {"verify_gateway_image": lambda data, sha, aws: image}):
            return PREFLIGHT["verify_gateway_inputs"](STACK, CERTIFICATES, b"review", "2" * 64,
                                                       lambda *call: deepcopy(self.reads[call]))

    def test_parameters_bind_both_slots_without_reading_values(self):
        result = self.verify()
        parameters = {slot: {item["ParameterKey"]: item["ParameterValue"] for item in items}
                      for slot, items in result["parameters"].items()}
        self.assertEqual(parameters["primary"]["ProviderSecretSuffix"], "aaaaaa")
        self.assertEqual(parameters["secondary"]["ProviderHostname"], "base-mainnet.infura.io")
        self.assertEqual(parameters["primary"]["InspectedPrivateSubnets"], ",".join(self.subnet_ids))
        self.assertEqual(parameters["primary"]["ImageSha256"], "1" * 64)
        self.assertEqual(parameters["primary"]["WalletHistory"], "enabled")
        self.assertFalse(result["providerCredentialContentsVerified"])
        self.assertFalse(result["financialExecutionEnabled"])

    def test_rejects_firewall_route_bypass(self):
        routes = self.reads[("ec2", "describe-route-tables", "--filters",
                             f"Name=association.subnet-id,Values={self.subnet_ids[0]}")]
        routes["RouteTables"][0]["Routes"][0]["GatewayId"] = "igw-" + "a" * 17
        with self.assertRaisesRegex(ValueError, "default"):
            self.verify()

    def test_rejects_provider_hostname_drift(self):
        stack = self.reads[("cloudformation", "describe-stacks", "--stack-name", STACK)]["Stacks"][0]
        stack["Parameters"][0]["ParameterValue"] = "mainnet.base.org"
        with self.assertRaisesRegex(ValueError, "provider hostnames"):
            self.verify()

    def test_rejects_stateless_inspection_bypass(self):
        self.policy["StatelessDefaultActions"] = ["aws:pass"]
        with self.assertRaisesRegex(ValueError, "default-deny"):
            self.verify()

    def test_rejects_live_rule_group_allowlist_drift(self):
        self.domains["Targets"].append(".alchemy.com")
        with self.assertRaisesRegex(ValueError, "provider TLS names"):
            self.verify()

    def test_rejects_pending_certificate(self):
        cert = self.reads[("acm", "describe-certificate", "--certificate-arn", CERTIFICATES["secondary"])]
        cert["Certificate"]["Status"] = "PENDING_VALIDATION"
        with self.assertRaisesRegex(ValueError, "secondary listener"):
            self.verify()

    def test_rejects_secret_arn_from_other_slot(self):
        operation = ("secretsmanager", "describe-secret", "--secret-id")
        self.reads[(*operation, "orio/base-rpc/secondary")]["ARN"] = self.reads[
            (*operation, "orio/base-rpc/primary")]["ARN"]
        with self.assertRaisesRegex(ValueError, "secondary secret"):
            self.verify()


if __name__ == "__main__":
    unittest.main()
