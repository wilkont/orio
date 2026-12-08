from hashlib import sha256
import json
from pathlib import Path
import runpy
import unittest

from test_verify_base_ledger_foundation import STACK, aws_fixture


VERIFY = runpy.run_path(str(Path(__file__).with_name("verify-base-ledger-rpc-services.py")))["verify_rpc_services"]


def fixtures():
    ids = ["vpce-svc-" + character * 17 for character in "ab"]
    names = ["com.amazonaws.vpce.us-east-1." + identifier for identifier in ids]
    services = [dict(serviceName=name, awsOwner=digit * 12, dnsName=f"base-rpc-{digit}.example.com")
                for name, digit in zip(names, "12")]
    manifest = {"schemaVersion": 1, "services": services}
    detail = [dict(ServiceName=service["serviceName"], ServiceId=identifier, Owner=service["awsOwner"],
                   ServiceRegion="us-east-1", ServiceType=[{"ServiceType": "Interface"}],
                   PrivateDnsName=service["dnsName"], PrivateDnsNameVerificationState="verified",
                   SupportedIpAddressTypes=["ipv4"], AcceptanceRequired=False,
                   AvailabilityZoneIds=["use1-az0", "use1-az1"]) for identifier, service in zip(ids, services)]
    aws = aws_fixture()
    aws[("ec2", "describe-vpc-endpoint-services")] = dict(ServiceDetails=list(reversed(detail)), ServiceNames=names)
    return manifest, aws


class BaseLedgerRpcServicesTest(unittest.TestCase):
    def verify(self, manifest, fixture, sha=None):
        data = json.dumps(manifest).encode()
        return VERIFY(STACK, data, sha or sha256(data).hexdigest(), lambda s, op, *args: fixture.pop((s, op)))

    def test_reports_exact_service_pair_in_reviewed_order_and_exposes_remaining_checks(self):
        manifest, fixture = fixtures()
        result = self.verify(manifest, fixture)
        self.assertEqual(fixture, {})
        self.assertEqual(result["writerProviderOrder"], [item["dnsName"] for item in manifest["services"]])
        self.assertEqual(result["status"], "BASE_LEDGER_RPC_SERVICE_METADATA_MATCHED")
        for key in ("routingVerified", "upstreamIndependenceVerified", "financialExecutionEnabled", "endpointsCreated"):
            self.assertIs(result[key], False)

    def test_rejects_unreviewed_bytes_or_duplicate_identity_before_aws_access(self):
        manifest, _ = fixtures()
        with self.assertRaises(ValueError):
            self.verify(manifest, {}, "0" * 64)
        for key in ("dnsName", "serviceName"):
            manifest, _ = fixtures()
            manifest["services"][1][key] = manifest["services"][0][key]
            with self.subTest(key=key), self.assertRaises(ValueError):
                self.verify(manifest, {})

    def test_rejects_aws_substitution_dns_drift_and_missing_zone(self):
        for key, value in {
            "ServiceId": "vpce-svc-other", "Owner": "789012345678", "PrivateDnsName": "other.example.com",
            "PrivateDnsNameVerificationState": "pendingVerification", "AvailabilityZoneIds": ["use1-az0"],
            "SupportedIpAddressTypes": ["ipv6"], "ServiceType": [{"ServiceType": "Gateway"}],
        }.items():
            manifest, fixture = fixtures()
            fixture[("ec2", "describe-vpc-endpoint-services")]["ServiceDetails"][0][key] = value
            with self.subTest(key=key), self.assertRaises(ValueError):
                self.verify(manifest, fixture)

    def test_accepts_consumer_zone_names_when_service_response_omits_zone_ids(self):
        manifest, fixture = fixtures()
        for subnet in fixture[("ec2", "describe-subnets")]["Subnets"]:
            subnet["AvailabilityZone"] = "us-east-1a" if subnet["AvailabilityZoneId"].endswith("0") else "us-east-1b"
        for service in fixture[("ec2", "describe-vpc-endpoint-services")]["ServiceDetails"]:
            del service["AvailabilityZoneIds"]
            service["AvailabilityZones"] = ["us-east-1a", "us-east-1b"]
        self.assertEqual(self.verify(manifest, fixture)["status"], "BASE_LEDGER_RPC_SERVICE_METADATA_MATCHED")


if __name__ == "__main__":
    unittest.main()
