"""Verify the exact paused Base settlement schedule using read-only AWS APIs."""

import argparse
import base64
from datetime import datetime, timezone
from hashlib import sha256
import json
from pathlib import Path
import re
import runpy
import subprocess


FOUNDATION = runpy.run_path(str(Path(__file__).with_name("verify-base-ledger-foundation.py")))
ACCOUNT, REGION = FOUNDATION["ACCOUNT"], FOUNDATION["REGION"]
require = FOUNDATION["require"]
NAME = "orio-base-ledger-catch-up"
WORKFLOW = f"arn:aws:states:{REGION}:{ACCOUNT}:stateMachine:{NAME}"
GROUP = f"arn:aws:scheduler:{REGION}:{ACCOUNT}:schedule-group/{NAME}"
SCHEDULE = f"arn:aws:scheduler:{REGION}:{ACCOUNT}:schedule/{NAME}/{NAME}"
ALARM = f"arn:aws:cloudwatch:{REGION}:{ACCOUNT}:alarm:{NAME}-faults"
WRITER = f"arn:aws:lambda:{REGION}:{ACCOUNT}:function:orio-base-ledger-prod"
TOPIC = f"arn:aws:sns:{REGION}:{ACCOUNT}:orio-base-ledger-operations"
TYPES = {"Schedule": "AWS::Scheduler::Schedule", "ScheduleGroup": "AWS::Scheduler::ScheduleGroup",
         "ScheduleRole": "AWS::IAM::Role", "WorkflowRole": "AWS::IAM::Role",
         "WorkflowFailureAlarm": "AWS::CloudWatch::Alarm", "WriterWorkflow": "AWS::StepFunctions::StateMachine"}


def workflow_definition(writer_version):
    choices = [{"Variable": f"$.Payload.{field}", "IsPresent": True}
               for field in ("ok", "financialExecutionEnabledByWorker", "completedSteps", "stop")]
    choices += [
        {"Variable": "$.Payload.ok", "BooleanEquals": True},
        {"Variable": "$.Payload.financialExecutionEnabledByWorker", "BooleanEquals": False},
        {"Variable": "$.Payload.completedSteps", "NumericGreaterThanEquals": 1},
        {"Variable": "$.Payload.completedSteps", "NumericLessThanEquals": 8},
        {"Or": [{"Variable": "$.Payload.stop", "StringEquals": stop} for stop in ("WAITING", "TIME_BUDGET", "STEP_LIMIT")]},
    ]
    return {"StartAt": "ImportFinalizedBatch", "TimeoutSeconds": 270, "States": {
        "ImportFinalizedBatch": {"Type": "Task", "Resource": "arn:aws:states:::lambda:invoke", "TimeoutSeconds": 250,
                                 "Parameters": {"FunctionName": writer_version, "Payload": {"action": "import-finalized-base-batch"}},
                                 "Next": "ConfirmWriterResult"},
        "ConfirmWriterResult": {"Type": "Choice", "Choices": [{"And": choices, "Next": "Confirmed"}],
                                "Default": "ReconciliationRequired"},
        "Confirmed": {"Type": "Succeed", "OutputPath": "$.Payload"},
        "ReconciliationRequired": {"Type": "Fail", "Error": "BaseLedgerReconciliationRequired",
                                   "Cause": "Inspect the durable cursor before resuming the private writer."},
    }}


def alarm_metrics():
    metrics = [{"Id": "faults", "Expression": "SUM(METRICS())", "ReturnData": True}]
    for key, namespace, metric, dimension, value in (
        ("failed", "AWS/States", "ExecutionsFailed", "StateMachineArn", WORKFLOW),
        ("timedout", "AWS/States", "ExecutionsTimedOut", "StateMachineArn", WORKFLOW),
        ("aborted", "AWS/States", "ExecutionsAborted", "StateMachineArn", WORKFLOW),
        ("deliveryerror", "AWS/Scheduler", "TargetErrorCount", "ScheduleGroup", NAME),
        ("deliverydropped", "AWS/Scheduler", "InvocationDroppedCount", "ScheduleGroup", NAME),
    ):
        metrics.append({"Id": key, "ReturnData": False, "MetricStat": {"Metric": {
            "Namespace": namespace, "MetricName": metric, "Dimensions": [{"Name": dimension, "Value": value}],
        }, "Period": 60, "Stat": "Sum"}})
    return sorted(metrics, key=lambda entry: entry["Id"])


def verify_role(aws, name, policy_name, service, origin, action, target):
    require(re.fullmatch(r"[A-Za-z0-9_+=,.@-]{1,64}", name), "Invalid schedule role name")
    args = ("--role-name", name)
    arn = f"arn:aws:iam::{ACCOUNT}:role/{name}"
    role = aws("iam", "get-role", *args)["Role"]
    trust = {"Version": "2012-10-17", "Statement": [{"Effect": "Allow", "Principal": {"Service": service},
             "Action": "sts:AssumeRole", "Condition": {"ArnEquals": {"aws:SourceArn": origin},
                                                        "StringEquals": {"aws:SourceAccount": ACCOUNT}}}]}
    require(role["Arn"] == arn and role["AssumeRolePolicyDocument"] == trust and not role.get("PermissionsBoundary"),
            "Workflow or schedule role trust differs from the reviewed policy")
    attached = aws("iam", "list-attached-role-policies", *args, "--no-paginate")
    inline = aws("iam", "list-role-policies", *args, "--no-paginate")
    require(attached["AttachedPolicies"] == [] and inline["PolicyNames"] == [policy_name]
            and not any(row.get("IsTruncated") or row.get("Marker") for row in (attached, inline)),
            "Workflow or schedule role has additional or unverified policies")
    policy = aws("iam", "get-role-policy", *args, "--policy-name", policy_name)["PolicyDocument"]
    require(policy == {"Version": "2012-10-17", "Statement": [{"Effect": "Allow", "Action": action, "Resource": target}]},
            "Workflow or schedule role permission differs from the reviewed policy")
    return arn


def verify_paused_schedule(stack_arn, writer_version, writer_digest, template_digest, operations_topic, aws=FOUNDATION["aws_read"]):
    require(re.fullmatch(rf"{FOUNDATION['CF_PREFIX']}:stack/{NAME}/{FOUNDATION['UUID']}", stack_arn)
            and re.fullmatch(rf"{WRITER}:[1-9][0-9]{{0,11}}", writer_version)
            and re.fullmatch(r"[a-f0-9]{64}", template_digest)
            and re.fullmatch(r"[A-Za-z0-9+/]{43}=", writer_digest)
            and base64.b64encode(base64.b64decode(writer_digest)).decode() == writer_digest and operations_topic in ("", TOPIC),
            "Expected the exact stack, immutable writer version, digests and approved topic")
    require(aws("sts", "get-caller-identity")["Account"] == ACCOUNT, "Unexpected AWS account")
    stacks = aws("cloudformation", "describe-stacks", "--stack-name", stack_arn)["Stacks"]
    require(len(stacks) == 1 and stacks[0]["StackId"] == stack_arn and stacks[0]["StackName"] == NAME
            and stacks[0]["StackStatus"] in FOUNDATION["LIFECYCLE_COMPLETE"] and not stacks[0].get("ParentId"),
            "Unexpected catch-up stack lifecycle or identity")
    parameters = stacks[0]["Parameters"]
    require(len(parameters) == 2 and {item["ParameterKey"]: item["ParameterValue"] for item in parameters} ==
            {"WriterVersionArn": writer_version, "OperationsTopicArn": operations_topic}, "Stack parameters differ from approved scope")
    body = aws("cloudformation", "get-template", "--stack-name", stack_arn, "--template-stage", "Original")["TemplateBody"]
    require(isinstance(body, str) and sha256((body.replace("\r\n", "\n").rstrip("\n")+"\n").encode()).hexdigest() == template_digest,
            "Original schedule template differs from the reviewed SHA-256")
    rows = aws("cloudformation", "list-stack-resources", "--stack-name", stack_arn)["StackResourceSummaries"]
    resources = {row["LogicalResourceId"]: row for row in rows}
    require(len(rows) == len(TYPES) and resources.keys() == TYPES.keys() and
            all(row["ResourceType"] == TYPES[uid] and row["ResourceStatus"] in FOUNDATION["LIFECYCLE_COMPLETE"]
                for uid, row in resources.items()), "Unexpected catch-up stack resources")
    workflow_role = verify_role(aws, resources["WorkflowRole"]["PhysicalResourceId"], "InvokeExactLedgerWriterVersion",
                                "states.amazonaws.com", WORKFLOW, "lambda:InvokeFunction", writer_version)
    schedule_role = verify_role(aws, resources["ScheduleRole"]["PhysicalResourceId"], "StartExactLedgerCatchUpWorkflow",
                                "scheduler.amazonaws.com", GROUP, "states:StartExecution", WORKFLOW)
    workflow = aws("stepfunctions", "describe-state-machine", "--state-machine-arn", WORKFLOW)
    require(workflow["stateMachineArn"] == WORKFLOW and workflow["roleArn"] == workflow_role
            and workflow["type"] == "STANDARD" and workflow["status"] == "ACTIVE"
            and json.loads(workflow["definition"]) == workflow_definition(writer_version), "Live catch-up workflow differs from the reviewed definition")
    alarms = aws("cloudwatch", "describe-alarms", "--alarm-names", f"{NAME}-faults", "--no-paginate")
    matches = alarms["MetricAlarms"]
    require(len(matches) == 1 and not alarms.get("NextToken"), "Expected one exact schedule alarm")
    alarm = matches[0]
    require(alarm["AlarmArn"] == ALARM and alarm["ActionsEnabled"] is bool(operations_topic)
            and alarm["AlarmActions"] == ([operations_topic] if operations_topic else [])
            and alarm.get("OKActions", []) == alarm.get("InsufficientDataActions", []) == []
            and alarm["Threshold"] == 1 and alarm["EvaluationPeriods"] == 1 and alarm.get("DatapointsToAlarm", 1) == 1
            and alarm["ComparisonOperator"] == "GreaterThanOrEqualToThreshold" and alarm["TreatMissingData"] == "notBreaching"
            and sorted(alarm["Metrics"], key=lambda entry: entry["Id"]) == alarm_metrics(), "Live alarm routing or metrics differ from the reviewed definition")
    if operations_topic:
        topic = aws("sns", "get-topic-attributes", "--topic-arn", operations_topic)["Attributes"]
        expected_policy = {"Version": "2012-10-17", "Statement": [{"Sid": "PublishFromExactLedgerAlarm", "Effect": "Allow",
            "Principal": {"Service": "cloudwatch.amazonaws.com"}, "Action": "sns:Publish", "Resource": TOPIC,
            "Condition": {"ArnEquals": {"aws:SourceArn": ALARM}, "StringEquals": {"aws:SourceAccount": ACCOUNT}}}]}
        require(topic["TopicArn"] == TOPIC and topic["Owner"] == ACCOUNT and json.loads(topic["Policy"]) == expected_policy,
                "Operations topic owner or alarm publication policy differs")
    writer = aws("lambda", "get-function-configuration", "--function-name", writer_version, "--query",
                 "{FunctionArn:FunctionArn,CodeSha256:CodeSha256,State:State,LastUpdateStatus:LastUpdateStatus,Timeout:Timeout,Version:Version}")
    require(writer["FunctionArn"] == writer_version and writer["Version"] == writer_version.rsplit(":", 1)[1]
            and writer["CodeSha256"] == writer_digest and writer["State"] == "Active" and writer["LastUpdateStatus"] == "Successful"
            and writer["Timeout"] == 240, "Writer identity, code or runtime timeout differs from the reviewed version")
    group = aws("scheduler", "get-schedule-group", "--name", NAME)
    schedule = aws("scheduler", "get-schedule", "--name", NAME, "--group-name", NAME)
    require(group["Arn"] == GROUP and group["State"] == "ACTIVE" and schedule["Arn"] == SCHEDULE
            and schedule["GroupName"] == NAME and schedule["State"] == "DISABLED"
            and schedule["ScheduleExpression"] == "rate(5 minutes)" and schedule["FlexibleTimeWindow"] == {"Mode": "OFF"}
            and not schedule.get("StartDate") and not schedule.get("EndDate") and schedule.get("ActionAfterCompletion", "NONE") == "NONE"
            and schedule["Target"] == {"Arn": WORKFLOW, "RoleArn": schedule_role, "Input": "{}",
                                      "RetryPolicy": {"MaximumEventAgeInSeconds": 60, "MaximumRetryAttempts": 0}},
            "Live schedule is enabled or differs from the reviewed configuration")
    running = aws("stepfunctions", "list-executions", "--state-machine-arn", WORKFLOW, "--status-filter", "RUNNING", "--no-paginate")
    concurrency = aws("lambda", "get-function-concurrency", "--function-name", WRITER)
    require(running["executions"] == [] and not running.get("nextToken") and concurrency.get("ReservedConcurrentExecutions") == 0,
            "A catch-up execution is running or the production writer is unpaused")
    return {"status": "PAUSED_BASE_LEDGER_SCHEDULE_VERIFIED", "observedAt": datetime.now(timezone.utc).isoformat(),
            "awsAccount": ACCOUNT, "awsRegion": REGION, "stackArn": stack_arn, "scheduleArn": SCHEDULE,
            "workflowArn": WORKFLOW, "writerVersionArn": writer_version, "codeSha256Base64": writer_digest,
            "templateSha256": template_digest, "alarmArn": ALARM, "operationsTopicArn": operations_topic or None,
            "scheduleEnabled": False, "writerReservedConcurrency": 0, "notificationDeliveryVerified": False,
            "financialExecutionEnabledByVerification": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stack_arn")
    parser.add_argument("writer_version_arn")
    parser.add_argument("writer_code_sha256_base64")
    parser.add_argument("template_sha256")
    parser.add_argument("--operations-topic-arn", default="")
    args = parser.parse_args()
    try:
        print(json.dumps(verify_paused_schedule(args.stack_arn, args.writer_version_arn, args.writer_code_sha256_base64,
                                                 args.template_sha256, args.operations_topic_arn)))
    except (ValueError, KeyError, TypeError, OSError, subprocess.SubprocessError) as exc:
        parser.exit(1, f"Schedule was not verified. {exc if isinstance(exc, ValueError) else 'AWS read-back was unavailable or incomplete.'}\n")


if __name__ == "__main__":
    main()
