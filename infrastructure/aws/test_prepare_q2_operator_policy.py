from copy import deepcopy
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
import unittest

spec = spec_from_file_location("q2_policy", Path(__file__).with_name("prepare-q2-operator-policy.py"))
q2 = module_from_spec(spec)
spec.loader.exec_module(q2)


def context():
    return {"version": 1, "notBefore": "2026-11-29T03:00:00Z", "expiresAt": "2026-11-30T03:00:00Z", "invokeWorker": False,
            "reviewed": [{"phase": "artifacts", "stackArn": q2.CFN + "stack/" + q2.STACKS["artifacts"] + "/" + "1" * 8 + "-1111-1111-1111-111111111111",
                          "changeSetArn": q2.CFN + "changeSet/orio-q2-artifacts-reviewed-1111111111111111/22222222-2222-2222-2222-222222222222"}]}


class ScopeTests(unittest.TestCase):
    def test_exact_change_set_filters_and_no_provisioning_or_secrets(self):
        cfg = context()
        report = q2.draft(cfg, "a" * 64)
        self.assertFalse(report["policyAttached"])
        self.assertEqual(report["reviewedChangeSets"][0]["changeSetArn"], cfg["reviewed"][0]["changeSetArn"])
        statements = report["roleInlinePolicy"]["Statement"]
        self.assertEqual(statements[0]["Condition"]["StringEquals"],
                         {"aws:RequestedRegion": "us-east-1", "cloudformation:ChangeSetName": "orio-q2-artifacts-reviewed-1111111111111111"})
        for st in statements:
            self.assertEqual(st["Resource"], cfg["reviewed"][0]["stackArn"])
            self.assertEqual(st["Condition"]["DateLessThan"]["aws:CurrentTime"], cfg["expiresAt"])
        self.assertEqual(set(sum([i["Action"] for i in statements], [])), {
            "cloudformation:DescribeChangeSet", "cloudformation:ExecuteChangeSet", "cloudformation:DescribeStacks",
            "cloudformation:DescribeStackEvents", "cloudformation:ListStackResources"})

    def test_wrong_region_stack_change_set_and_long_window_fail(self):
        base = context()
        for key, operation in (("stackArn", lambda a: a.replace("us-east-1", "us-west-1")),
                               ("stackArn", lambda a: a.replace("q2-artifacts", "production")),
                               ("changeSetArn", lambda a: a.replace("artifacts-reviewed", "worker-reviewed")),
                               ("changeSetArn", lambda a: a + "*")):
            with self.subTest(key=key):
                cfg = deepcopy(base)
                cfg["reviewed"][0][key] = operation(cfg["reviewed"][0][key])
                with self.assertRaises(ValueError):
                    q2.draft(cfg, "a" * 64)
        with self.assertRaisesRegex(ValueError, "cannot exceed"):
            q2.draft({**base, "expiresAt": "2026-11-30T03:00:01Z"}, "a" * 64)
        with self.assertRaisesRegex(ValueError, "24 hours"):
            q2.draft({**base, "expiresAt": "2026-11-29T02:00:00Z"}, "a" * 64)

    def test_worker_invocation_can_be_reviewed_separately(self):
        cfg = {**context(), "reviewed": [], "invokeWorker": True}
        statements = q2.draft(cfg, "b" * 64)["roleInlinePolicy"]["Statement"]
        self.assertEqual(statements[0]["Resource"], q2.WORKER)
        self.assertEqual(statements[0]["Action"], ["lambda:GetFunctionConcurrency", "lambda:InvokeFunction"])
        with self.assertRaisesRegex(ValueError, "leave the role empty"):
            q2.draft({**cfg, "invokeWorker": False}, "b" * 64)


if __name__ == "__main__":
    unittest.main()
