from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path
import unittest


spec = spec_from_file_location("closure", Path(__file__).with_name("verify-q2-foundation-closure.py"))
closure = module_from_spec(spec)
spec.loader.exec_module(closure)


class ClosureTest(unittest.TestCase):
    stack = "arn:aws:cloudformation:us-east-1:720232346199:stack/orio-autonomous-qualification-q2-foundation/12345678-aaaa-bbbb-cccc-123456789012"

    def fixture(self, eip="192.0.2.5", override=None):
        ids = {"stackArn": self.stack, "database": closure.DB, "eip": eip,
               "vpc": "vpc-0123456789abcdef0", "nat": "nat-0123456789abcdef0",
               "secretArn": "arn:aws:secretsmanager:us-east-1:720232346199:secret:rds!db-example"}
        physical = {"Database": ids["database"], "Network": ids["vpc"], "Nat": ids["nat"], "NatAddress": eip}
        template = json.loads(closure.TEMPLATE.read_text())["Resources"]
        rows = [{"LogicalResourceId": name, "PhysicalResourceId": physical.get(name, name),
                 "ResourceType": resource["Type"], "ResourceStatus": "DELETE_COMPLETE"}
                for name, resource in template.items()]
        calls = []
        eip_flag, eip_error = closure.eip_selector(eip)

        def aws(service, operation, *args):
            calls.append((service, operation, *args))
            if override and operation in override:
                value = override[operation]
                if isinstance(value, Exception):
                    raise value
                if callable(value):
                    return value(rows)
                return value
            if operation == "get-caller-identity":
                return {"Account": closure.ACCOUNT}
            if operation == "describe-stacks":
                return {"Stacks": [{"StackId": self.stack, "StackStatus": "DELETE_COMPLETE"}]}
            if operation == "list-stack-resources":
                return {"StackResourceSummaries": rows}
            if operation == "describe-addresses":
                self.assertEqual(args, (eip_flag, eip))
            if operation == "describe-nat-gateways":
                return {"NatGateways": [{"NatGatewayId": ids["nat"], "State": "deleted"}]}
            raise closure.AwsFailure({
                "describe-db-instances": "DBInstanceNotFound", "describe-vpcs": "InvalidVpcID.NotFound",
                "describe-addresses": eip_error, "describe-secret": "ResourceNotFoundException",
            }[operation])

        return ids, calls, aws

    def test_public_ip_and_allocation_id_are_verified_with_the_correct_selector(self):
        for eip, flag in (("192.0.2.5", "--public-ips"), ("eipalloc-0123456789abcdef0", "--allocation-ids")):
            with self.subTest(eip=eip):
                ids, _, aws = self.fixture(eip)
                self.assertEqual(closure.verify(ids, self.stack, aws)["elasticIpIdentifierType"], flag)

    def test_cloudformation_binds_the_exact_eip_before_service_lookups(self):
        ids, calls, aws = self.fixture()
        ids["eip"] = "192.0.2.6"
        with self.assertRaisesRegex(ValueError, "Physical identity mismatch"):
            closure.verify(ids, self.stack, aws)
        self.assertFalse(any(c[1] == "describe-addresses" for c in calls))

    def test_incomplete_history_or_nonterminal_resource_is_not_closed(self):
        for mutate in (lambda rows: {"StackResourceSummaries": rows[:-1]},
                       lambda rows: {"StackResourceSummaries": rows, "NextToken": "more"},
                       lambda rows: {"StackResourceSummaries": [{**rows[0], "ResourceStatus": "DELETE_FAILED"}, *rows[1:]]}):
            ids, _, aws = self.fixture(override={"list-stack-resources": mutate})
            with self.assertRaisesRegex(ValueError, "resource history"):
                closure.verify(ids, self.stack, aws)

    def test_forbidden_or_existing_resources_are_not_treated_as_absent(self):
        for override in ({"describe-addresses": closure.AwsFailure("UnauthorizedOperation")},
                         {"describe-addresses": {"Addresses": [{"PublicIp": "192.0.2.5"}]}},
                         {"describe-nat-gateways": {"NatGateways": [{"NatGatewayId": "nat-0123456789abcdef0", "State": "deleting"}]}},
                         {"describe-secret": {"DeletedDate": 123}}):
            ids, _, aws = self.fixture(override=override)
            with self.assertRaises(ValueError):
                closure.verify(ids, self.stack, aws)

    def test_wrong_stack_account_and_invalid_ipv4_fail_closed(self):
        ids, calls, aws = self.fixture()
        with self.assertRaisesRegex(ValueError, "inventory"):
            closure.verify(ids, self.stack.replace("720232346199", "123456789012"), aws)
        ids["eip"] = "192.000.2.5"
        with self.assertRaises(ValueError):
            closure.verify(ids, self.stack, aws)
        self.assertEqual(calls, [])
        ids, calls, aws = self.fixture(override={"get-caller-identity": {"Account": "123456789012"}})
        with self.assertRaisesRegex(ValueError, "Wrong AWS account"):
            closure.verify(ids, self.stack, aws)
        self.assertEqual(len(calls), 1)
