"""Verify the reviewed ORIO production artifact transfer with AWS reads only."""

import argparse
import base64
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess


ACCOUNT = '720232346199'
REGION = 'us-east-1'
BUCKET = 'orio-base-ledger-artifacts-720232346199-useast1'
STACK = 'orio-base-ledger-artifacts'
CHANGE_SET = 'orio-base-ledger-artifacts-review-e6e87a4'
TYPES = {'Artifacts': 'AWS::S3::Bucket', 'TransportPolicy': 'AWS::S3::BucketPolicy'}
COMPONENTS = {'install': 'base-ledger-install-worker.json', 'writer': 'base-ledger-writer.json'}
PUBLIC_BLOCK = dict.fromkeys(('BlockPublicAcls', 'BlockPublicPolicy', 'IgnorePublicAcls', 'RestrictPublicBuckets'), True)
HEX = re.compile(r'[a-f0-9]{64}')
UUID = r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}'


def require(predicate, message):
    if not predicate:
        raise ValueError(message)


def pinned(path, expected, limit):
    require(isinstance(expected, str) and HEX.fullmatch(expected), 'Invalid expected artifact SHA-256')
    with path.open('rb') as source:
        data = source.read(limit + 1)
    require(0 < len(data) <= limit and sha256(data).hexdigest() == expected, 'Pinned file differs')
    return data


def load_review(manifest_path, manifest_digest, review_path, review_digest, template_directory):
    manifest = json.loads(pinned(manifest_path, manifest_digest, 65_536))
    review = json.loads(pinned(review_path, review_digest, 65_536))
    require((manifest['awsAccount'], manifest['region'], manifest['targetBucket']) == (ACCOUNT, REGION, BUCKET), 'Unexpected artifact bucket scope')
    require((review['account'], review['region']) == (ACCOUNT, REGION), 'Unexpected AWS review scope')
    prefix = f'arn:aws:cloudformation:{REGION}:{ACCOUNT}:'
    stack, changes = review['stackArn'], review['changeSetArn']
    require(re.fullmatch(re.escape(prefix + f'stack/{STACK}/') + UUID, stack)
            and re.fullmatch(re.escape(prefix + f'changeSet/{CHANGE_SET}/') + UUID, changes), 'Unexpected stack or change set')
    require((review['stackStatus'], review['executionStatus'], review['physicalResourceCount']) ==
            ('REVIEW_IN_PROGRESS', 'AVAILABLE', 0), 'Review evidence is not the expected original preview')
    template_digest = manifest['bucketTemplateSha256']
    require(review['originalAwsTemplateSha256'] == template_digest, 'Bucket template differs from the AWS review')
    pinned(template_directory / 'base-ledger-artifacts.yaml', template_digest, 65_536)

    files = {}
    for package in manifest['packages']:
        component = package['component']
        require(component in COMPONENTS and component not in files and package['deploymentTemplate'] == COMPONENTS[component],
                'Unexpected or duplicate artifact component')
        pinned(template_directory / COMPONENTS[component], package['deploymentTemplateSha256'], 131_072)
        name, spec = package['localArtifact'], package['knownDeploymentParameters']
        require(isinstance(name, str) and re.fullmatch(r'[a-z0-9][a-z0-9-]{1,128}\.zip', name), 'Invalid artifact basename')
        path = manifest_path.parent / name
        require(not path.is_symlink() and path.is_file(), 'Artifact must be a local regular file')
        data = pinned(path, spec['ArtifactSha256'], 16 * 1024 * 1024)
        checksum = base64.b64encode(sha256(data).digest()).decode('ascii')
        object_key = f'base-ledger-{component}/{spec["ArtifactSha256"]}.zip'
        require((package['objectKey'], package['sizeBytes'], package['checksumSha256Base64'], spec['CodeSha256'], spec['ArtifactBucket']) ==
                (object_key, len(data), checksum, checksum, BUCKET) and package['s3ObjectVersion'] is None,
                'Artifact package differs from its exact transfer parameters')
        files[component] = {'objectKey': object_key, 'sizeBytes': len(data), 'checksumSha256Base64': checksum}
    require(files.keys() == COMPONENTS.keys(), 'Both reviewed artifacts are required')
    return {'stackArn': stack, 'changeSetArn': changes, 'bucketTemplateSha256': template_digest,
            'transferManifestSha256': manifest_digest, 'awsReviewSha256': review_digest, 'packages': files}


def preview(aws, scope):
    reviewed = aws('cloudformation', 'describe-change-set', '--change-set-name', scope['changeSetArn'])
    require((reviewed.get('ChangeSetId'), reviewed.get('StackId'), reviewed.get('Status'), reviewed.get('ExecutionStatus')) ==
            (scope['changeSetArn'], scope['stackArn'], 'CREATE_COMPLETE', 'AVAILABLE'), 'Change set is unavailable or changed')
    require(not any(reviewed.get(key) for key in ('Capabilities', 'Parameters', 'RoleARN', 'ParentChangeSetId',
                'RootChangeSetId', 'IncludeNestedStacks', 'NextToken', 'ImportExistingResources')), 'Unexpected change set scope')
    additions = reviewed.get('Changes', [])
    require(len(additions) == 2, 'Expected exactly two bucket resources')
    seen = {}
    for item in additions:
        change = item['ResourceChange']
        require(item['Type'] == 'Resource' and change['Action'] == 'Add' and not change.get('PhysicalResourceId')
                and not change.get('ChangeSetId') and change.get('Replacement') in (None, 'False'), 'Unreviewed resource action')
        seen[change['LogicalResourceId']] = change['ResourceType']
    require(seen == TYPES, 'Bucket resource types differ from review')
    response = aws('cloudformation', 'get-template', '--change-set-name', scope['changeSetArn'], '--template-stage', 'Original')
    body = response.get('TemplateBody')
    require('Original' in response.get('StagesAvailable', []) and isinstance(body, str)
            and sha256(body.encode('utf-8')).hexdigest() == scope['bucketTemplateSha256'], 'AWS original template bytes differ')
    require_stack(aws, scope, 'REVIEW_IN_PROGRESS')
    resources = aws('cloudformation', 'list-stack-resources', '--stack-name', scope['stackArn'])
    require(not resources.get('NextToken') and resources.get('StackResourceSummaries') == [], 'Preview already has physical resources')
    return {'status': 'BUCKET_PREVIEW_MATCHES', 'resourceAdditions': seen}


def require_stack(aws, scope, status):
    data = aws('cloudformation', 'describe-stacks', '--stack-name', scope['stackArn'])
    require(not data.get('NextToken') and len(data.get('Stacks', [])) == 1, 'Unexpected stack readback')
    stack = data['Stacks'][0]
    require((stack['StackId'], stack['StackName'], stack['StackStatus']) == (scope['stackArn'], STACK, status)
            and not stack.get('ParentId'), 'Stack identity or state changed')
    return stack


def bucket(aws, scope, versions=None):
    stack = require_stack(aws, scope, 'CREATE_COMPLETE')
    require(any(item.get('OutputKey') == 'CodeBucket' and item.get('OutputValue') == BUCKET for item in stack.get('Outputs', [])),
            'Stack did not provision the exact artifact bucket')
    listed = aws('cloudformation', 'list-stack-resources', '--stack-name', scope['stackArn'])
    resources = listed.get('StackResourceSummaries', [])
    require(not listed.get('NextToken') and len(resources) == 2
            and {resource['LogicalResourceId']: resource['ResourceType'] for resource in resources} == TYPES
            and all(resource.get('ResourceStatus') == 'CREATE_COMPLETE' for resource in resources)
            and any(resource['LogicalResourceId'] == 'Artifacts' and resource.get('PhysicalResourceId') == BUCKET for resource in resources),
            'Exact bucket resources are missing or the stack scope changed')

    def read(operation, *extra):
        return aws('s3api', operation, '--bucket', BUCKET, '--expected-bucket-owner', ACCOUNT, *extra)

    require(read('get-bucket-location').get('LocationConstraint') in (None, REGION), 'Bucket region differs')
    require(read('get-public-access-block').get('PublicAccessBlockConfiguration') == PUBLIC_BLOCK
            and read('get-bucket-policy-status').get('PolicyStatus', {}).get('IsPublic') is False, 'Bucket public access is not fully blocked')
    require(read('get-bucket-ownership-controls').get('OwnershipControls', {}).get('Rules') == [{'ObjectOwnership': 'BucketOwnerEnforced'}],
            'Bucket ownership enforcement is missing')
    require(read('get-bucket-versioning').get('Status') == 'Enabled', 'Bucket versioning is not enabled')
    rules = read('get-bucket-encryption').get('ServerSideEncryptionConfiguration', {}).get('Rules', [])
    require(len(rules) == 1 and rules[0].get('ApplyServerSideEncryptionByDefault') == {'SSEAlgorithm': 'AES256'}, 'Bucket encryption differs')
    arn = 'arn:aws:s3:::' + BUCKET
    policy = json.loads(read('get-bucket-policy')['Policy'])
    require(policy == {'Version': '2012-10-17', 'Statement': [{'Sid': 'RequireTLS', 'Effect': 'Deny', 'Principal': '*',
        'Action': 's3:*', 'Resource': [arn, arn + '/*'], 'Condition': {'Bool': {'aws:SecureTransport': 'false'}}}]}, 'Bucket TLS policy differs')

    objects = {}
    if versions is not None:
        require(versions.keys() == COMPONENTS.keys() and all(isinstance(version, str) and version != 'null'
                and re.fullmatch(r'[A-Za-z0-9_~+/=][A-Za-z0-9_.~+/=-]{0,1023}', version) for version in versions.values()),
                'Supply exact S3 version IDs for both objects')
        for component, version in versions.items():
            expected = scope['packages'][component]
            obj = read('head-object', '--key', expected['objectKey'], '--version-id', version, '--checksum-mode', 'ENABLED')
            require((obj.get('VersionId'), obj.get('ContentLength'), obj.get('ChecksumSHA256'), obj.get('ServerSideEncryption')) ==
                    (version, expected['sizeBytes'], expected['checksumSha256Base64'], 'AES256')
                    and obj.get('ChecksumType') in (None, 'FULL_OBJECT') and obj.get('DeleteMarker') is not True,
                    'Uploaded object does not match the exact version, size, encryption and checksum')
            objects[component] = {'versionId': version, **expected}
    return {'status': 'BUCKET_AND_OBJECTS_MATCH' if objects else 'BUCKET_CONTROLS_MATCH', 'objects': objects}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('phase', choices=('preview', 'bucket'))
    parser.add_argument('manifest', type=Path)
    parser.add_argument('manifest_sha256')
    parser.add_argument('aws_review', type=Path)
    parser.add_argument('aws_review_sha256')
    parser.add_argument('new_report', type=Path)
    parser.add_argument('--install-version')
    parser.add_argument('--writer-version')
    args = parser.parse_args()
    versions = {'install': args.install_version, 'writer': args.writer_version}
    if any(versions.values()) and (args.phase != 'bucket' or not all(versions.values())):
        parser.error('Use both version IDs with the bucket phase')

    def aws(*params):
        result = subprocess.run(['aws', *params, '--region', REGION, '--output', 'json', '--no-cli-pager', '--no-cli-auto-prompt'],
                                stdin=subprocess.DEVNULL, capture_output=True, check=True, timeout=20,
                                env={**os.environ, 'AWS_IGNORE_CONFIGURED_ENDPOINT_URLS': 'true', 'AWS_MAX_ATTEMPTS': '1'})
        require(len(result.stdout) <= 262_144, 'AWS readback exceeds the report limit')
        return json.loads(result.stdout)

    try:
        require(not args.new_report.exists() and args.new_report.suffix == '.json', 'Supply a new private report path')
        scope = load_review(args.manifest, args.manifest_sha256, args.aws_review, args.aws_review_sha256, Path(__file__).resolve().parent)
        require(aws('sts', 'get-caller-identity').get('Account') == ACCOUNT, 'Unexpected AWS caller account')
        outcome = preview(aws, scope) if args.phase == 'preview' else bucket(aws, scope, versions if all(versions.values()) else None)
        report = {'awsAccount': ACCOUNT, 'awsRegion': REGION, 'artifactBucket': BUCKET, **scope, **outcome,
                  'transferAuthorized': False, 'financialExecutionEnabled': False}
        with args.new_report.open('x', encoding='utf-8') as file:
            file.write(json.dumps(report, indent=2) + '\n')
        print(outcome['status'])
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError):
        parser.exit(1, 'Artifact evidence unavailable. Check the pinned files, AWS session, phase and exact object versions.\n')


if __name__ == '__main__':
    main()
