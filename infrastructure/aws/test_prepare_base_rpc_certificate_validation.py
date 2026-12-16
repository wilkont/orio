from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path
import runpy
import unittest


TOOL = runpy.run_path(str(Path(__file__).with_name("prepare-base-rpc-certificate-validation.py")))
ACM_ARN = "arn:aws:acm:us-east-1:720232346199:certificate/"
ARNS = [ACM_ARN + f"f7a0b5b2-51c6-45d2-9c9b-234277d5d03{last}" for last in ("1", "2")]


class CertificateValidationTest(unittest.TestCase):
    def setUp(self):
        self.certs = {}
        for slot, arn, label in zip(TOOL["SLOTS"], ARNS, ("a", "b")):
            domain = f"base-rpc-{slot}.orio.io"
            self.certs[arn] = {
                "CertificateArn": arn, "DomainName": domain, "SubjectAlternativeNames": [domain],
                "Type": "AMAZON_ISSUED", "Status": "PENDING_VALIDATION", "KeyAlgorithm": "EC-prime256v1",
                "Options": {"Export": "DISABLED"}, "DomainValidationOptions": [{
                    "DomainName": domain, "ValidationMethod": "DNS", "ValidationStatus": "PENDING_VALIDATION",
                    "ResourceRecord": {"Type": "CNAME", "Name": f"_{label * 32}.{domain}.",
                                       "Value": f"_{label * 32}.test.acm-validations.aws."},
                }],
            }
        self.zone = {
            "HostedZone": {"Id": f"/hostedzone/{TOOL['ZONE_ID']}", "Name": "orio.io.",
                           "Config": {"PrivateZone": False}},
            "DelegationSet": {"NameServers": sorted(TOOL["NAME_SERVERS"])},
        }
        self.inventory = {"ResourceRecordSets": []}
        self.dns_account = TOOL["DNS_ACCOUNT"]

    def acm(self, service, operation, *args):
        if (service, operation) == ("sts", "get-caller-identity"):
            return {"Account": TOOL["ACCOUNT"]}
        self.assertEqual((service, operation, args[0]), ("acm", "describe-certificate", "--certificate-arn"))
        return {"Certificate": self.certs[args[1]]}

    def dns(self, service, operation, *args):
        if (service, operation) == ("sts", "get-caller-identity"):
            return {"Account": self.dns_account}
        if (service, operation) == ("route53", "get-hosted-zone"):
            self.assertEqual(args, ("--id", TOOL["ZONE_ID"]))
            return self.zone
        self.assertEqual((service, operation, *args),
                         ("route53", "list-resource-record-sets", "--hosted-zone-id", TOOL["ZONE_ID"]))
        return self.inventory

    def plan(self):
        data = json.dumps(TOOL["read_certificate_records"](ARNS, self.acm)).encode()
        return TOOL["plan_dns_validation"](data, sha256(data).hexdigest(), self.dns)["Changes"]

    def test_exact_create_only_batch_and_reconciliation(self):
        changes = self.plan()
        self.assertEqual([c["Action"] for c in changes], ["CREATE", "CREATE"])
        for change, arn in zip(changes, ARNS):
            a = self.certs[arn]["DomainValidationOptions"][0]["ResourceRecord"]
            self.assertEqual(change["ResourceRecordSet"], {
                "Name": a["Name"], "Type": "CNAME", "TTL": 300, "ResourceRecords": [{"Value": a["Value"]}],
            })
        self.inventory["ResourceRecordSets"].append({**changes[0]["ResourceRecordSet"], "TTL": 600})
        self.assertEqual(self.plan(), changes[1:])
        self.inventory["ResourceRecordSets"].append(changes[1]["ResourceRecordSet"])
        self.assertEqual(self.plan(), [])

    def test_conflicting_record_and_incomplete_inventory_stop(self):
        record = deepcopy(self.plan()[0]["ResourceRecordSet"])
        record["ResourceRecords"] = [{"Value": "mismatch.example."}]
        self.inventory["ResourceRecordSets"].append(record)
        with self.assertRaisesRegex(ValueError, "Conflicting"):
            self.plan()
        self.inventory["NextToken"] = "more-data"
        with self.assertRaisesRegex(ValueError, "Incomplete"):
            self.plan()

    def test_stale_request_swapped_slots_and_wrong_zone_stop(self):
        self.certs[ARNS[0]]["Status"] = "VALIDATION_TIMED_OUT"
        with self.assertRaisesRegex(ValueError, "current non-exportable"):
            self.plan()
        self.certs[ARNS[0]]["Status"] = "PENDING_VALIDATION"
        self.certs[ARNS[0]]["Options"]["Export"] = "ENABLED"
        with self.assertRaisesRegex(ValueError, "current non-exportable"):
            self.plan()
        self.certs[ARNS[0]]["Options"]["Export"] = "DISABLED"
        with self.assertRaises(ValueError):
            TOOL["read_certificate_records"](ARNS[::-1], self.acm)
        self.zone["HostedZone"]["Config"]["PrivateZone"] = True
        with self.assertRaisesRegex(ValueError, "exact public"):
            self.plan()
        self.dns_account = TOOL["ACCOUNT"]
        with self.assertRaisesRegex(ValueError, "Unexpected Route 53 account"):
            self.plan()

    def test_changed_readback_fails_before_dns_access(self):
        data = json.dumps(TOOL["read_certificate_records"](ARNS, self.acm)).encode()
        with self.assertRaisesRegex(ValueError, "digest differs"):
            TOOL["plan_dns_validation"](data + b"\n", sha256(data).hexdigest(),
                                        lambda *_: self.fail("AWS call before digest verification"))


if __name__ == "__main__":
    unittest.main()
