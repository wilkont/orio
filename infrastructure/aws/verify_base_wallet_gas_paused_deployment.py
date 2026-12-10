"""Verify uploaded wallet gas ZIPs, an unexecuted preview, or a paused deployment with AWS reads."""

import argparse
import base64
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess

from prepare_base_wallet_gas_paused_deployment import ACCOUNT, REGION, BUCKET, TEMPLATE, COMPONENTS, bounded_file


STACK_NAME = 'orio-base-wallet-gas-paused'
CFN_ARN = f'arn:aws:cloudformation:{REGION}:{ACCOUNT}:'
UUID = r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}'
HEX = r'[a-f0-9]{64}'
VERSION = r'(?!null$)[A-Za-z0-9._~+/=-]{1,1024}'


def require(condition, message):
    if not condition:
        raise ValueError(message)


def load_scope(path, digest, versions, template_path):
    from cfnlint.decode import decode_str

    data = bounded_file(path, 65_536)
    require(re.fullmatch(HEX, digest) and sha256(data).hexdigest() == digest, 'Offline review SHA-256 differs')
    scope = json.loads(data)
    require((scope['status'], scope['awsAccount'], scope['awsRegion'], scope['targetBucket'], scope['template'],
             scope['financialExecutionEnabled']) ==
            ('PAUSED_WALLET_GAS_DEPLOYMENT_REVIEW', ACCOUNT, REGION, BUCKET, TEMPLATE, False), 'Unexpected review scope')
    require(versions.keys() == scope['packages'].keys() == COMPONENTS.keys(), 'Both exact package versions are required')
    template_bytes = bounded_file(template_path, 65_536)
    require(sha256(template_bytes).hexdigest() == scope['templateSha256'], 'Reviewed template SHA-256 differs')
    template, errors = decode_str(template_bytes.decode('utf-8'))
    require(not errors and template, 'Invalid reviewed CloudFormation template')
    parameters = {}
    for component, version in versions.items():
        item, title = scope['packages'][component], component.capitalize()
        known = item['knownDeploymentParameters']
        value = known[f'{title}ArtifactSha256']
        require(re.fullmatch(VERSION, version) and re.fullmatch(HEX, value) and item['functionName'] == COMPONENTS[component]
                and item['objectKey'] == f'base-wallet-gas-{component}/{value}.zip'
                and item['checksumSha256Base64'] == known[f'{title}CodeSha256'] ==
                base64.b64encode(bytes.fromhex(value)).decode('ascii'), 'Unexpected package identity')
        parameters.update({**known, f'{title}ArtifactVersion': version})
    return scope, template, parameters


def verify_private_bucket(aws, bucket=BUCKET):
    def read(operation, *args):
        return aws('s3api', operation, '--bucket', bucket, '--expected-bucket-owner', ACCOUNT, *args)

    block = read('get-public-access-block').get('PublicAccessBlockConfiguration')
    require(block == dict.fromkeys(('BlockPublicAcls', 'IgnorePublicAcls', 'BlockPublicPolicy', 'RestrictPublicBuckets'), True)
            and read('get-bucket-policy-status').get('PolicyStatus', {}).get('IsPublic') is False,
            'Artifact bucket is not private')
    require(read('get-bucket-versioning').get('Status') == 'Enabled'
            and read('get-bucket-ownership-controls').get('OwnershipControls', {}).get('Rules') ==
            [{'ObjectOwnership': 'BucketOwnerEnforced'}], 'Artifact bucket versioning or ownership differs')


def verify_objects(aws, scope, versions):
    verify_private_bucket(aws)
    for component, version in versions.items():
        package = scope['packages'][component]
        response = aws('s3api', 'head-object', '--bucket', BUCKET, '--expected-bucket-owner', ACCOUNT,
                       '--key', package['objectKey'], '--version-id', version, '--checksum-mode', 'ENABLED')
        verify_object_metadata(component, package, version, response)


def verify_object_metadata(component, package, version, response):
    expected = (version, package['sizeBytes'], package['checksumSha256Base64'], 'AES256')
    require((response.get('VersionId'), response.get('ContentLength'), response.get('ChecksumSHA256'),
             response.get('ServerSideEncryption')) == expected and not response.get('DeleteMarker')
            and response.get('ChecksumType') in (None, 'FULL_OBJECT'), f'{component} S3 object differs')


def verify_template(aws, reviewed, selector, identifier):
    from cfnlint.decode import decode_str

    result = aws('cloudformation', 'get-template', selector, identifier, '--template-stage', 'Original')
    body = result.get('TemplateBody')
    observed, errors = decode_str(body) if isinstance(body, str) else (body, [])
    require('Original' in result.get('StagesAvailable', []) and not errors and observed == reviewed,
            'AWS original template differs from local review')


def stack_state(aws, stack, *states):
    response = aws('cloudformation', 'describe-stacks', '--stack-name', stack)
    require(not response.get('NextToken') and len(response.get('Stacks', [])) == 1, 'Unexpected stack readback')
    actual = response['Stacks'][0]
    require((actual['StackId'], actual['StackName']) == (stack, STACK_NAME) and actual['StackStatus'] in states
            and not actual.get('ParentId'), 'Stack state or identity differs')
    return actual


def verify_preview(aws, scope, template, parameters, stack, change_set):
    expected_arn = re.escape(CFN_ARN) + r'changeSet/orio-base-wallet-gas-paused-[A-Za-z0-9-]+/' + UUID
    require(re.fullmatch(expected_arn, change_set), 'Unexpected change set ARN')
    actual = aws('cloudformation', 'describe-change-set', '--change-set-name', change_set)
    require((actual['ChangeSetId'], actual['StackId'], actual['Status'], actual['ExecutionStatus']) ==
            (change_set, stack, 'CREATE_COMPLETE', 'AVAILABLE') and actual.get('Capabilities') == ['CAPABILITY_NAMED_IAM']
            and not any(actual.get(key) for key in ('NextToken', 'RoleARN', 'IncludeNestedStacks', 'ParentChangeSetId',
                                                    'RootChangeSetId', 'ImportExistingResources')), 'AWS preview scope differs')
    require(parameter_map(actual) == parameters, 'CloudFormation parameters differ from verified S3 artifacts')
    changes = {}
    for item in actual['Changes']:
        resource = item['ResourceChange']
        name = resource['LogicalResourceId']
        require(item['Type'] == 'Resource' and resource['Action'] == 'Add' and name not in changes
                and resource.get('Replacement') in (None, 'False') and not resource.get('PhysicalResourceId')
                and not resource.get('ChangeSetId'), 'AWS preview contains an unexpected action')
        changes[name] = resource['ResourceType']
    require(changes == scope['expectedResources'], 'AWS preview resources differ from the reviewed eight additions')
    verify_template(aws, template, '--change-set-name', change_set)
    stack_state(aws, stack, 'REVIEW_IN_PROGRESS')
    require(aws('cloudformation', 'list-stack-resources', '--stack-name', stack) == {'StackResourceSummaries': []},
            'Unexecuted stack already has resources')
    return 'PAUSED_CHANGE_SET_MATCHES'


def parameter_map(response):
    items = response.get('Parameters', [])
    parameters = {item['ParameterKey']: item['ParameterValue'] for item in items}
    require(len(items) == len(parameters) and not any(item.get('UsePreviousValue') for item in items),
            'Unexpected CloudFormation parameters')
    return parameters


def verify_deployed(aws, scope, template, parameters, stack):
    completed = ('CREATE_COMPLETE', 'UPDATE_COMPLETE')
    actual = stack_state(aws, stack, *completed)
    require(parameter_map(actual) == parameters, 'Deployed stack parameters differ')
    verify_template(aws, template, '--stack-name', stack)
    response = aws('cloudformation', 'list-stack-resources', '--stack-name', stack)
    resources = response.get('StackResourceSummaries', [])
    require(not response.get('NextToken') and len(resources) == len(scope['expectedResources'])
            and {r['LogicalResourceId']: r['ResourceType'] for r in resources} == scope['expectedResources']
            and all(r['ResourceStatus'] in completed for r in resources), 'Deployed stack resources differ')
    physical = {r['LogicalResourceId']: r['PhysicalResourceId'] for r in resources}
    outputs = {item['OutputKey']: item['OutputValue'] for item in actual.get('Outputs', [])}
    require(outputs.keys() == {'IssuerVersionArn', 'StagerVersionArn'}, 'Published outputs differ')

    for component, name in COMPONENTS.items():
        logical = component.capitalize()
        expected = template['Resources'][logical]['Properties']
        arn = f'arn:aws:lambda:{REGION}:{ACCOUNT}:function:{name}'
        version_arn = outputs[f'{logical}VersionArn']
        require(re.fullmatch(re.escape(arn) + r':[1-9][0-9]{0,11}', version_arn)
                and physical[logical] == name and physical[f'{logical}Version'] == version_arn, 'Published Lambda identity differs')
        version = version_arn.rsplit(':', 1)[1]
        role = template['Resources'][f'{logical}Role']['Properties']
        role_name = role['RoleName']
        require(physical[f'{logical}Role'] == role_name, 'Lambda role resource differs')
        for qualifier in ('$LATEST', version):
            qualified = arn if qualifier == '$LATEST' else version_arn
            config = aws('lambda', 'get-function-configuration', '--function-name', name, '--qualifier', qualifier)
            require(config['FunctionArn'] in ({arn, arn + ':$LATEST'} if qualifier == '$LATEST' else {qualified})
                    and config['Version'] == qualifier and config.get('State') == 'Active'
                    and config['CodeSha256'] == parameters[f'{logical}CodeSha256']
                    and config['Environment']['Variables'] == expected['Environment']['Variables']
                    and config['Role'] == f'arn:aws:iam::{ACCOUNT}:role/{role_name}'
                    and all(config.get(key) == expected[key] for key in ('Runtime', 'Handler', 'Architectures', 'Timeout', 'MemorySize'))
                    and not any(config.get('VpcConfig', {}).values()) and not config.get('Layers')
                    and not config.get('FileSystemConfigs'), 'Lambda version, package or paused configuration differs')
            require(aws('lambda', 'get-policy', '--function-name', qualified, absent=True) is None,
                    'Unexpected Lambda resource-based invocation policy')
        require(aws('lambda', 'get-function-concurrency', '--function-name', name).get('ReservedConcurrentExecutions') == 0,
                'Wallet gas concurrency is not zero')
        for operation, field in (('list-aliases', 'Aliases'), ('list-function-url-configs', 'FunctionUrlConfigs'),
                                 ('list-event-source-mappings', 'EventSourceMappings')):
            require(aws('lambda', operation, '--function-name', name).get(field) == [], 'Unexpected Lambda route or trigger')
        require(aws('iam', 'get-role', '--role-name', role_name)['Role']['AssumeRolePolicyDocument'] == role['AssumeRolePolicyDocument']
                and aws('iam', 'list-attached-role-policies', '--role-name', role_name).get('AttachedPolicies') == [],
                'Paused role trust or managed grants changed')
        [policy] = role['Policies']
        policy_name = policy['PolicyName']
        require(aws('iam', 'list-role-policies', '--role-name', role_name).get('PolicyNames') == [policy_name]
                and aws('iam', 'get-role-policy', '--role-name', role_name, '--policy-name', policy_name)['PolicyDocument'] ==
                policy['PolicyDocument'], 'Paused role inline policy differs')
    return 'PAUSED_LAMBDA_VERSIONS_MATCH'


def read_aws(*args, absent=False):
    result = subprocess.run(['aws', *args, '--region', REGION, '--output', 'json', '--no-cli-pager', '--no-cli-auto-prompt'],
                            stdin=subprocess.DEVNULL, capture_output=True, timeout=20,
                            env={**os.environ, 'AWS_IGNORE_CONFIGURED_ENDPOINT_URLS': 'true', 'AWS_MAX_ATTEMPTS': '1'})
    if absent and args[:2] == ('lambda', 'get-policy') and result.returncode and b'(ResourceNotFoundException)' in result.stderr:
        return None
    require(result.returncode == 0 and 0 < len(result.stdout) <= 262_144, 'AWS read failed or returned oversized data')
    return json.loads(result.stdout)


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('phase', choices=('objects', 'preview', 'deployed'))
    cli.add_argument('review', type=Path)
    cli.add_argument('review_sha256')
    cli.add_argument('new_report', type=Path)
    cli.add_argument('--issuer-version', required=True)
    cli.add_argument('--stager-version', required=True)
    cli.add_argument('--stack')
    cli.add_argument('--change-set')
    args = cli.parse_args()
    versions = {'issuer': args.issuer_version, 'stager': args.stager_version}
    try:
        require((args.phase == 'objects') == (args.stack is None) and
                (args.phase == 'preview') == (args.change_set is not None), 'Supply exact identifiers for the selected phase')
        if args.stack is not None:
            require(re.fullmatch(re.escape(CFN_ARN + f'stack/{STACK_NAME}/') + UUID, args.stack), 'Unexpected stack ARN')
        require(not args.new_report.exists() and args.new_report.suffix == '.json', 'Supply a new JSON report path')
        scope, template, parameters = load_scope(args.review, args.review_sha256, versions, Path(__file__).with_name(TEMPLATE))
        require(read_aws('sts', 'get-caller-identity').get('Account') == ACCOUNT, 'Unexpected AWS account')
        verify_objects(read_aws, scope, versions)
        status = 'PAUSED_ARTIFACT_VERSIONS_MATCH'
        if args.phase == 'preview':
            status = verify_preview(read_aws, scope, template, parameters, args.stack, args.change_set)
        if args.phase == 'deployed':
            status = verify_deployed(read_aws, scope, template, parameters, args.stack)
        report = {'status': status, 'awsAccount': ACCOUNT, 'awsRegion': REGION, 'reviewSha256': args.review_sha256,
                  'verifiedDeploymentParameters': parameters, 'stackArn': args.stack, 'changeSetArn': args.change_set,
                  'awsMutations': False, 'financialExecutionEnabled': False}
        with args.new_report.open('x', encoding='utf-8') as file:
            file.write(json.dumps(report, indent=2) + '\n')
        print(status)
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError) as error:
        cli.exit(1, f'Paused deployment evidence unavailable. {error}\n')


if __name__ == '__main__':
    main()
