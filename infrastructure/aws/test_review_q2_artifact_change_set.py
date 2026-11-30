from copy import deepcopy
from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path
import unittest

spec = spec_from_file_location("review_q2", Path(__file__).with_name("review-q2-artifact-change-set.py"))
q2 = module_from_spec(spec)
spec.loader.exec_module(q2)


def fixture():
    b = q2.bootstrap
    template = Path(__file__).with_name(Path(b.TEMPLATE).name).read_bytes()
    name = "orio-q2-artifacts-reviewed-0123456789abcdef"
    stack_id = q2.CFN + "stack/" + b.STACK + "/12345678-1234-1234-1234-123456789abc"
    change_id = q2.CFN + "changeSet/" + name + "/23456789-2345-2345-2345-23456789abcd"
    params = [{"ParameterKey": "RunId", "ParameterValue": "q2"}]
    packet = {"status": "UNAPPLIED_Q2_ARTIFACT_CHANGE_SET_PACKET", "account": b.ACCOUNT, "region": b.REGION,
              "baseChainId": b.CHAIN, "approvedForExecution": False, "templateSha256": q2.sha(template),
              "changeSetDraft": {"StackName": b.STACK, "ChangeSetName": name, "ChangeSetType": "CREATE",
                                 "RoleARN": b.SERVICE_ROLE, "Parameters": params, "TemplateBody": template.decode()}}
    described = {"Status": "CREATE_COMPLETE", "ExecutionStatus": "AVAILABLE", "StackName": b.STACK, "StackId": stack_id,
                 "ChangeSetName": name, "ChangeSetId": change_id, "Parameters": deepcopy(params), "Changes": [
                     {"Type": "Resource", "ResourceChange": {"Action": "Add", "ResourceType": kind, "LogicalResourceId": logical}}
                     for logical, kind in q2.TYPES.items()]}
    original = {"StagesAvailable": ["Original", "Processed"], "TemplateBody": template.decode()}
    processed = {**original, "TemplateBody": json.loads(template)}
    stacks = {"Stacks": [{"StackName": b.STACK, "StackId": stack_id, "StackStatus": "REVIEW_IN_PROGRESS", "RoleARN": b.SERVICE_ROLE}]}
    return packet, "a" * 64, described, original, processed, stacks


class ReadbackTests(unittest.TestCase):
    def test_matches_semantically_identical_template_formats_but_not_authority(self):
        args = fixture()
        output = q2.review(*args)
        self.assertEqual(output["stackArn"], args[2]["StackId"])
        self.assertTrue(output["observedStackRoleMatches"])
        self.assertFalse(output["changeSetExecutionRoleIndependentlyVerified"])
        self.assertFalse(output["approvedForExecution"])
        del args[5]["Stacks"][0]["RoleARN"]
        self.assertFalse(q2.review(*args)["observedStackRoleMatches"])

    def test_rejects_parameter_status_template_and_role_drift(self):
        for mutation in (
            lambda a: a[2]["Parameters"][0].update(ParameterValue="prod"),
            lambda a: a[2].update(ExecutionStatus="EXECUTE_COMPLETE"),
            lambda a: a[2].update(NextToken="partial"),
            lambda a: a[2].update(Capabilities=["CAPABILITY_IAM"]),
            lambda a: a[2]["Changes"][0]["ResourceChange"].update(Action="Modify"),
            lambda a: a[4]["TemplateBody"]["Resources"]["Artifacts"]["Properties"]["PublicAccessBlockConfiguration"].update(BlockPublicPolicy=1),
            lambda a: a[5]["Stacks"][0].update(RoleARN="arn:aws:iam::720232346199:role/unrelated"),
        ):
            args = fixture()
            mutation(args)
            with self.assertRaises(ValueError):
                q2.review(*args)


if __name__ == "__main__":
    unittest.main()
