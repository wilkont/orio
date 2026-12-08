from pathlib import Path
import re
import unittest

from cfnlint.decode import decode


class BaseLedgerCatchUpScheduleTest(unittest.TestCase):
    def setUp(self):
        self.template, errors = decode(str(Path(__file__).with_name("base-ledger-catch-up-schedule.yaml")))
        self.assertFalse(errors)
        self.resources = self.template["Resources"]

    def test_schedule_is_disabled_and_roles_can_only_start_the_fixed_workflow_or_version(self):
        self.assertEqual(set(self.resources), {
            "WorkflowRole", "WriterWorkflow", "ScheduleGroup", "ScheduleRole", "Schedule", "WorkflowFailureAlarm",
        })
        self.assertTrue(all(resource["Condition"] == "Target" for resource in self.resources.values()))
        version_pattern = self.template["Parameters"]["WriterVersionArn"]["AllowedPattern"]
        prefix = "arn:aws:lambda:us-east-1:720232346199:function:orio-base-ledger-prod:"
        self.assertIsNotNone(re.fullmatch(version_pattern, prefix + "42"))
        for value in (prefix + "$LATEST", prefix + "live", prefix + "0", prefix.replace("720232346199", "710096437887") + "42"):
            self.assertIsNone(re.fullmatch(version_pattern, value))
        schedule = self.resources["Schedule"]["Properties"]
        self.assertEqual(schedule["State"], "DISABLED")
        self.assertEqual(schedule["GroupName"], {"Ref": "ScheduleGroup"})
        self.assertEqual(schedule["FlexibleTimeWindow"], {"Mode": "OFF"})
        self.assertEqual(schedule["Target"], {
            "Arn": {"Ref": "WriterWorkflow"}, "RoleArn": {"Fn::GetAtt": ["ScheduleRole", "Arn"]},
            "Input": "{}", "RetryPolicy": {"MaximumEventAgeInSeconds": 60, "MaximumRetryAttempts": 0},
        })
        for role, service, origin, action, resource in (
            ("WorkflowRole", "states.amazonaws.com",
             "arn:aws:states:us-east-1:720232346199:stateMachine:orio-base-ledger-catch-up",
             "lambda:InvokeFunction", "WriterVersionArn"),
            ("ScheduleRole", "scheduler.amazonaws.com", {"Fn::GetAtt": ["ScheduleGroup", "Arn"]},
             "states:StartExecution", "WriterWorkflow"),
        ):
            props = self.resources[role]["Properties"]
            self.assertNotIn("ManagedPolicyArns", props)
            self.assertEqual(props["AssumeRolePolicyDocument"]["Statement"], [{
                "Effect": "Allow", "Principal": {"Service": service}, "Action": "sts:AssumeRole",
                "Condition": {"ArnEquals": {"aws:SourceArn": origin}, "StringEquals": {"aws:SourceAccount": "720232346199"}},
            }])
            self.assertEqual(len(props["Policies"]), 1)
            self.assertEqual(props["Policies"][0]["PolicyDocument"]["Statement"], [
                {"Effect": "Allow", "Action": action, "Resource": {"Ref": resource}},
            ])

    def test_writer_reconciliation_response_fails_without_an_automatic_retry(self):
        workflow = self.resources["WriterWorkflow"]["Properties"]
        self.assertEqual(workflow["RoleArn"], {"Fn::GetAtt": ["WorkflowRole", "Arn"]})
        definition = workflow["Definition"]
        states = definition["States"]
        self.assertEqual(definition["StartAt"], "ImportFinalizedBatch")
        self.assertEqual(states["ImportFinalizedBatch"], {
            "Type": "Task", "Resource": "arn:aws:states:::lambda:invoke", "TimeoutSeconds": 250,
            "Parameters": {"FunctionName": {"Ref": "WriterVersionArn"}, "Payload": {"action": "import-finalized-base-batch"}},
            "Next": "ConfirmWriterResult",
        })
        self.assertLess(states["ImportFinalizedBatch"]["TimeoutSeconds"], definition["TimeoutSeconds"])
        self.assertEqual(self.resources["Schedule"]["Properties"]["ScheduleExpression"], "rate(5 minutes)")
        self.assertLess(definition["TimeoutSeconds"], 300)
        decision = states["ConfirmWriterResult"]
        self.assertEqual(decision["Default"], "ReconciliationRequired")
        self.assertEqual(states["ReconciliationRequired"]["Type"], "Fail")
        [success] = decision["Choices"]
        self.assertEqual(success["Next"], "Confirmed")
        self.assertEqual(success["And"], [
            {"Variable": f"$.Payload.{field}", "IsPresent": True}
            for field in ("ok", "financialExecutionEnabledByWorker", "completedSteps", "stop")
        ] + [
            {"Variable": "$.Payload.ok", "BooleanEquals": True},
            {"Variable": "$.Payload.financialExecutionEnabledByWorker", "BooleanEquals": False},
            {"Variable": "$.Payload.completedSteps", "NumericGreaterThanEquals": 1},
            {"Variable": "$.Payload.completedSteps", "NumericLessThanEquals": 8},
            {"Or": [{"Variable": "$.Payload.stop", "StringEquals": stop} for stop in ("WAITING", "TIME_BUDGET", "STEP_LIMIT")]},
        ])
        alarm = self.resources["WorkflowFailureAlarm"]["Properties"]
        self.assertEqual(alarm["MetricName"], "ExecutionsFailed")
        self.assertEqual(alarm["Dimensions"], [{"Name": "StateMachineArn", "Value": {"Ref": "WriterWorkflow"}}])
        self.assertNotIn("AlarmActions", alarm)
