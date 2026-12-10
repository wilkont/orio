from base64 import b64encode
from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path
import runpy
import unittest

from cfnlint.decode import decode


DIRECTORY = Path(__file__).parent
VERIFIER = runpy.run_path(str(DIRECTORY / "verify-base-ledger-schedule.py"))
TEMPLATE = DIRECTORY / "base-ledger-catch-up-schedule.yaml"
NAME, ACCOUNT, REGION = (VERIFIER[key] for key in ("NAME", "ACCOUNT", "REGION"))
WORKFLOW, GROUP, SCHEDULE, ALARM, WRITER, TOPIC = (VERIFIER[key] for key in ("WORKFLOW", "GROUP", "SCHEDULE", "ALARM", "WRITER", "TOPIC"))
STACK = f"arn:aws:cloudformation:{REGION}:{ACCOUNT}:stack/{NAME}/00000000-0000-0000-0000-000000000001"
VERSION = WRITER + ":19"
CODE = b64encode(b"a" * 32).decode()
TEMPLATE_SHA = sha256(TEMPLATE.read_bytes().replace(b"\r\n", b"\n")).hexdigest()


class Fixture:
    def __init__(self, topic=""):
        loaded, errors = decode(str(TEMPLATE))
        if errors:
            raise ValueError(errors)
        resources = loaded["Resources"]
        roles = {"ScheduleRole": "schedule-role", "WorkflowRole": "workflow-role"}
        refs = {"WriterVersionArn": VERSION, "WriterWorkflow": WORKFLOW, "ScheduleGroup": NAME}
        attributes = {"ScheduleGroup": GROUP, **{key: f"arn:aws:iam::{ACCOUNT}:role/{value}" for key, value in roles.items()}}

        def render(value):
            if isinstance(value, list):
                return [render(entry) for entry in value]
            if not isinstance(value, dict):
                return value
            if value.keys() == {"Ref"}:
                return refs[value["Ref"]]
            if value.keys() == {"Fn::GetAtt"}:
                return attributes[value["Fn::GetAtt"][0]]
            return {key: render(child) for key, child in value.items()}

        workflow = resources["WriterWorkflow"]["Properties"]
        schedule = resources["Schedule"]["Properties"]
        alarm = resources["WorkflowFailureAlarm"]["Properties"]
        body = TEMPLATE.read_text(encoding="utf8").rstrip("\n")
        self.responses = {
            ("sts", "get-caller-identity"): {"Account": ACCOUNT},
            ("cloudformation", "describe-stacks"): {"Stacks": [{"StackName": NAME, "StackId": STACK, "StackStatus": "CREATE_COMPLETE",
                "Parameters": [{"ParameterKey": "WriterVersionArn", "ParameterValue": VERSION},
                               {"ParameterKey": "OperationsTopicArn", "ParameterValue": topic}]}]},
            ("cloudformation", "get-template"): {"TemplateBody": body},
            ("cloudformation", "list-stack-resources"): {"StackResourceSummaries": [
                {"LogicalResourceId": key, "ResourceType": resource["Type"], "PhysicalResourceId": roles.get(key, key),
                 "ResourceStatus": "CREATE_COMPLETE"} for key, resource in resources.items()]},
            ("stepfunctions", "describe-state-machine"): {"stateMachineArn": WORKFLOW, "roleArn": render(workflow["RoleArn"]),
                "type": workflow["StateMachineType"], "status": "ACTIVE", "definition": json.dumps(render(workflow["Definition"]))},
            ("stepfunctions", "list-executions"): {"executions": []},
            ("cloudwatch", "describe-alarms"): {"MetricAlarms": [{"AlarmArn": ALARM, "ActionsEnabled": bool(topic),
                "AlarmActions": [topic] if topic else [], **{key: render(alarm[key]) for key in (
                    "Metrics", "EvaluationPeriods", "Threshold", "ComparisonOperator", "TreatMissingData")}}]},
            ("lambda", "get-function-configuration"): {"FunctionArn": VERSION, "Version": "19", "CodeSha256": CODE,
                "State": "Active", "LastUpdateStatus": "Successful", "Timeout": 240},
            ("lambda", "get-function-concurrency"): {"ReservedConcurrentExecutions": 0},
            ("scheduler", "get-schedule-group"): {"Arn": GROUP, "State": "ACTIVE"},
            ("scheduler", "get-schedule"): {"Arn": SCHEDULE, **{key: render(schedule[key]) for key in (
                "GroupName", "State", "ScheduleExpression", "FlexibleTimeWindow", "Target")}},
        }
        self.roles = {}
        if topic:
            topic_template, errors = decode(str(DIRECTORY / "base-ledger-operations-topic.yaml"))
            if errors:
                raise ValueError(errors)
            refs["OperationsTopic"] = TOPIC
            policy = topic_template["Resources"]["AlarmPublicationPolicy"]["Properties"]["PolicyDocument"]
            self.responses[("sns", "get-topic-attributes")] = {"Attributes": {
                "TopicArn": TOPIC, "Owner": ACCOUNT, "Policy": json.dumps(render(policy)),
            }}
        for key, name in roles.items():
            props = resources[key]["Properties"]
            self.roles[name] = {"get-role": {"Role": {"Arn": attributes[key],
                                                     "AssumeRolePolicyDocument": render(props["AssumeRolePolicyDocument"])}},
                                "list-attached-role-policies": {"AttachedPolicies": []},
                                "list-role-policies": {"PolicyNames": [props["Policies"][0]["PolicyName"]]},
                                "get-role-policy": {"PolicyDocument": render(props["Policies"][0]["PolicyDocument"])}}
        self.calls = []

    def read(self, service, operation, *args):
        self.calls.append((service, operation, *args))
        if service == "iam":
            return deepcopy(self.roles[args[args.index("--role-name")+1]][operation])
        return deepcopy(self.responses[(service, operation)])


def verify(fixture, topic="", **overrides):
    return VERIFIER["verify_paused_schedule"](**{"stack_arn": STACK, "writer_version": VERSION, "writer_digest": CODE,
        "template_digest": TEMPLATE_SHA, "operations_topic": topic, "aws": fixture.read, **overrides})


class VerifyBaseLedgerScheduleTest(unittest.TestCase):
    def test_approved_disabled_rollout_and_notification_boundary(self):
        for topic in ("", TOPIC):
            fixture = Fixture(topic)
            proof = verify(fixture, topic)
            self.assertEqual(proof["status"], "PAUSED_BASE_LEDGER_SCHEDULE_VERIFIED")
            self.assertEqual(proof["operationsTopicArn"], topic or None)
            self.assertFalse(proof["notificationDeliveryVerified"])
            self.assertFalse(proof["scheduleEnabled"])
            self.assertIn(("stepfunctions", "list-executions", "--state-machine-arn", WORKFLOW, "--status-filter", "RUNNING", "--no-paginate"),
                          fixture.calls)

    def test_scope_fails_before_aws_on_alias_wrong_budget_scope_or_noncanonical_digest(self):
        for patch in ({"writer_version": WRITER+":latest"}, {"writer_digest": "not a digest"},
                      {"operations_topic": TOPIC+"-other"}, {"stack_arn": STACK.replace(NAME, "test-stack")}):
            fixture = Fixture()
            with self.assertRaisesRegex(ValueError, "exact stack"):
                verify(fixture, **patch)
            self.assertEqual(fixture.calls, [])

    def test_rejects_metadata_drift_and_runnable_worker(self):
        checks = [
            (("scheduler", "get-schedule"), "State", "ENABLED", "Live schedule"),
            (("scheduler", "get-schedule-group"), "State", "DELETING", "Live schedule"),
            (("lambda", "get-function-configuration"), "CodeSha256", b64encode(b"b"*32).decode(), "Writer identity"),
            (("stepfunctions", "describe-state-machine"), "definition", '{"States":{}}', "catch-up workflow"),
            (("stepfunctions", "list-executions"), "executions", [{}], "execution is running"),
            (("lambda", "get-function-concurrency"), "ReservedConcurrentExecutions", 1, "writer is unpaused"),
            (("cloudformation", "get-template"), "TemplateBody", "Different template", "Original schedule template"),
        ]
        for operation, field, value, reason in checks:
            with self.subTest(field=field):
                fixture = Fixture()
                fixture.responses[operation][field] = value
                with self.assertRaisesRegex(ValueError, reason):
                    verify(fixture)

    def test_rejects_alarm_and_iam_changes(self):
        fixture = Fixture(TOPIC)
        fixture.responses["cloudwatch", "describe-alarms"]["MetricAlarms"][0]["AlarmActions"].append(TOPIC+"-other")
        with self.assertRaisesRegex(ValueError, "Live alarm routing"):
            verify(fixture, TOPIC)
        fixture = Fixture(TOPIC)
        fixture.responses["sns", "get-topic-attributes"]["Attributes"]["Policy"] = '{}'
        with self.assertRaisesRegex(ValueError, "publication policy"):
            verify(fixture, TOPIC)
        fixture = Fixture()
        fixture.roles["workflow-role"]["get-role-policy"]["PolicyDocument"]["Statement"][0]["Resource"] = "*"
        with self.assertRaisesRegex(ValueError, "role permission"):
            verify(fixture)
        fixture = Fixture()
        fixture.roles["schedule-role"]["list-attached-role-policies"]["IsTruncated"] = True
        with self.assertRaisesRegex(ValueError, "unverified policies"):
            verify(fixture)
