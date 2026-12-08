from pathlib import Path
import unittest

from cfnlint.decode import decode


class BaseRpcGatewayCertificatesTest(unittest.TestCase):
    def test_only_two_non_exportable_listener_certificates_in_the_target_account(self):
        template, errors = decode(str(Path(__file__).with_name("base-rpc-gateway-certificates.yaml")))
        self.assertFalse(errors)
        self.assertEqual(template["Conditions"]["Target"], {"Fn::And": [
            {"Fn::Equals": [{"Ref": "AWS::AccountId"}, "720232346199"]},
            {"Fn::Equals": [{"Ref": "AWS::Region"}, "us-east-1"]},
        ]})
        resources = template["Resources"]
        self.assertEqual(set(resources), {"PrimaryCertificate", "SecondaryCertificate"})
        for name, resource in resources.items():
            gateway = name.removesuffix("Certificate").lower()
            self.assertEqual(resource["Type"], "AWS::CertificateManager::Certificate")
            self.assertEqual(resource["Condition"], "Target")
            self.assertEqual(resource["Properties"], {
                "DomainName": f"base-rpc-{gateway}.orio.io", "KeyAlgorithm": "EC_prime256v1",
                "CertificateExport": "DISABLED", "CertificateTransparencyLoggingPreference": "ENABLED",
                "ValidationMethod": "DNS", "Tags": [
                    {"Key": "Project", "Value": "ORIO-SPC-3"}, {"Key": "Gateway", "Value": gateway},
                ],
            })
            self.assertEqual(template["Outputs"][f"{name}Arn"], {"Condition": "Target", "Value": {"Ref": name}})
