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

    def test_alarm_covers_failed_executions_and_missed_delivery_without_a_default_recipient(self):
        alarm = self.resources["WorkflowFailureAlarm"]["Properties"]
        self.assertEqual(alarm["Metrics"], [{"Id": "faults", "Expression": "SUM(METRICS())", "ReturnData": True}] + [
            {"Id": metric_id, "ReturnData": False, "MetricStat": {"Metric": {
                "Namespace": namespace, "MetricName": name,
                "Dimensions": [{"Name": dimension, "Value": {"Ref": resource}}],
            }, "Period": 60, "Stat": "Sum"}}
            for metric_id, namespace, name, dimension, resource in (
                ("failed", "AWS/States", "ExecutionsFailed", "StateMachineArn", "WriterWorkflow"),
                ("timedout", "AWS/States", "ExecutionsTimedOut", "StateMachineArn", "WriterWorkflow"),
                ("aborted", "AWS/States", "ExecutionsAborted", "StateMachineArn", "WriterWorkflow"),
                ("deliveryerror", "AWS/Scheduler", "TargetErrorCount", "ScheduleGroup", "ScheduleGroup"),
                ("deliverydropped", "AWS/Scheduler", "InvocationDroppedCount", "ScheduleGroup", "ScheduleGroup"),
            )
        ])
        self.assertEqual(alarm["Threshold"], 1)
        self.assertEqual(alarm["EvaluationPeriods"], 1)
        self.assertEqual(alarm["ComparisonOperator"], "GreaterThanOrEqualToThreshold")
        self.assertEqual(alarm["TreatMissingData"], "notBreaching")
        topic = self.template["Parameters"]["OperationsTopicArn"]
        self.assertEqual(topic["Default"], "")
        self.assertIsNotNone(re.fullmatch(topic["AllowedPattern"], "arn:aws:sns:us-east-1:720232346199:orio-on-call"))
        self.assertIsNone(re.fullmatch(topic["AllowedPattern"], "arn:aws:sns:us-east-1:710096437887:orio-on-call"))
        self.assertIsNone(re.fullmatch(topic["AllowedPattern"], "arn:aws:sns:us-east-2:720232346199:orio-on-call"))
        self.assertEqual(self.template["Conditions"]["HasOperationsTopic"], {
            "Fn::Not": [{"Fn::Equals": [{"Ref": "OperationsTopicArn"}, ""]}],
        })
        self.assertEqual(alarm["ActionsEnabled"], {"Fn::If": ["HasOperationsTopic", True, False]})
        self.assertEqual(alarm["AlarmActions"], {"Fn::If": [
            "HasOperationsTopic", [{"Ref": "OperationsTopicArn"}], {"Ref": "AWS::NoValue"},
        ]})

    def test_dedicated_topic_has_no_subscribers_and_only_accepts_the_bound_service_alarm(self):
        topic_stack, errors = decode(str(Path(__file__).with_name("base-ledger-operations-topic.yaml")))
        self.assertFalse(errors)
        self.assertEqual(topic_stack["Conditions"]["Target"], self.template["Conditions"]["Target"])
        self.assertEqual(set(topic_stack["Resources"]), {"OperationsTopic", "AlarmPublicationPolicy"})
        topic = topic_stack["Resources"]["OperationsTopic"]
        self.assertEqual(topic, {
            "Type": "AWS::SNS::Topic", "Condition": "Target", "Properties": {"TopicName": "orio-base-ledger-operations"},
        })
        alarm_name = self.resources["WorkflowFailureAlarm"]["Properties"]["AlarmName"]
        topic_ref = {"Ref": "OperationsTopic"}
        policy = topic_stack["Resources"]["AlarmPublicationPolicy"]
        self.assertEqual(policy["Type"], "AWS::SNS::TopicPolicy")
        self.assertEqual(policy["Condition"], "Target")
        self.assertEqual(policy["Properties"]["Topics"], [topic_ref])
        self.assertEqual(policy["Properties"]["PolicyDocument"]["Statement"], [{
            "Sid": "PublishFromExactLedgerAlarm", "Effect": "Allow", "Principal": {"Service": "cloudwatch.amazonaws.com"},
            "Action": "sns:Publish", "Resource": topic_ref, "Condition": {
                "ArnEquals": {"aws:SourceArn": f"arn:aws:cloudwatch:us-east-1:720232346199:alarm:{alarm_name}"},
                "StringEquals": {"aws:SourceAccount": "720232346199"},
            },
        }])
        self.assertEqual(topic_stack["Outputs"]["OperationsTopicArn"], {"Condition": "Target", "Value": topic_ref})
