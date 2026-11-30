from hashlib import sha256
from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

script = Path(__file__).with_name("review-q2-artifact-role.py")
spec = spec_from_file_location("role_review", script)
review = module_from_spec(spec)
spec.loader.exec_module(review)


def fixture():
    draft = review.bootstrap.service_role_draft()
    return {"identity": {"Account": review.bootstrap.ACCOUNT, "Arn": draft["arn"]},
            "role": {"Role": {"Arn": draft["arn"], "RoleName": review.ROLE_NAME, "Path": "/",
                              "RoleId": "AROA0123456789ABCDE",
                              "AssumeRolePolicyDocument": draft["trustDraft"]}},
            "attached": {"AttachedPolicies": []}, "inlineNames": {"PolicyNames": [review.POLICY_NAME]},
            "inlinePolicy": {"RoleName": review.ROLE_NAME, "PolicyName": review.POLICY_NAME,
                             "PolicyDocument": draft["inlinePolicyDraft"]}}


class RoleReadbackTests(unittest.TestCase):
    def test_matching_documents_are_not_authorization(self):
        report = review.compare(fixture(), "a" * 64)
        self.assertEqual(report["roleArn"], review.bootstrap.SERVICE_ROLE)
        self.assertFalse(report["effectiveIamVerified"])
        self.assertFalse(report["changeSetExecutionRoleIndependentlyVerified"])
        self.assertFalse(report["approvedForExecution"])

    def test_rejects_access_drift_and_incomplete_readbacks(self):
        for change in (
            lambda e: e["identity"].update(Account="710096437887"),
            lambda e: e["role"]["Role"].update(Path="/elsewhere/"),
            lambda e: e["role"]["Role"].update(Tags=[{"Key": "Access", "Value": "extra"}]),
            lambda e: e["role"]["Role"].update(PermissionsBoundary={"PermissionsBoundaryArn": "different"}),
            lambda e: e["role"]["Role"]["AssumeRolePolicyDocument"]["Statement"][0].pop("Condition"),
            lambda e: e["attached"].update(AttachedPolicies=[{"PolicyName": "extra"}]),
            lambda e: e["inlineNames"].update(Marker="more"),
            lambda e: e["inlineNames"]["PolicyNames"].append("also-allowed"),
            lambda e: e["inlinePolicy"].update(RoleName="orio-operator"),
            lambda e: e["inlinePolicy"]["PolicyDocument"]["Statement"][0].update(Resource="*"),
            lambda e: e["inlinePolicy"]["PolicyDocument"]["Statement"][1]["Action"].append("s3:GetObject"),
        ):
            evidence = fixture()
            change(evidence)
            with self.assertRaises(ValueError):
                review.compare(evidence, "a" * 64)

    def test_cli_binds_input_and_does_not_overwrite(self):
        with TemporaryDirectory() as directory:
            data = Path(directory, "readback.json")
            report = Path(directory, "report.json")
            data.write_bytes(json.dumps(fixture()).encode())
            digest = sha256(data.read_bytes()).hexdigest()
            cmd = [sys.executable, str(script), str(data)]
            self.assertNotEqual(subprocess.run([*cmd, "a" * 64, str(report)], capture_output=True).returncode, 0)
            self.assertFalse(report.exists())
            result = subprocess.run([*cmd, digest, str(report)], capture_output=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(json.loads(report.read_bytes())["evidenceSha256"], digest)
            self.assertNotEqual(subprocess.run([*cmd, digest, str(report)], capture_output=True).returncode, 0)


if __name__ == "__main__":
    unittest.main()
