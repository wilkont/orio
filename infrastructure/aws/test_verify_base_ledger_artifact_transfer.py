import base64
from hashlib import sha256
import importlib.util
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest


SPEC = importlib.util.spec_from_file_location('artifact_readback', Path(__file__).with_name('verify-base-ledger-artifact-transfer.py'))
readback = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(readback)


class ArtifactReadbackTest(unittest.TestCase):
    def setUp(self):
        self.scope = {'stackArn': f'arn:aws:cloudformation:{readback.REGION}:{readback.ACCOUNT}:stack/{readback.STACK}/' +
                      '11111111-1111-1111-1111-111111111111',
                      'changeSetArn': f'arn:aws:cloudformation:{readback.REGION}:{readback.ACCOUNT}:changeSet/{readback.CHANGE_SET}/' +
                      '22222222-2222-2222-2222-222222222222',
                      'bucketTemplateSha256': sha256(b'fixture bucket template').hexdigest(),
                      'packages': {name: {'objectKey': f'base-ledger-{name}/example.zip', 'sizeBytes': 42,
                                          'checksumSha256Base64': base64.b64encode(sha256(name.encode()).digest()).decode()}
                                   for name in readback.COMPONENTS}}
        self.preview = {'ChangeSetId': self.scope['changeSetArn'], 'StackId': self.scope['stackArn'],
                        'Status': 'CREATE_COMPLETE', 'ExecutionStatus': 'AVAILABLE', 'Parameters': [], 'Capabilities': [],
                        'Changes': [{'Type': 'Resource', 'ResourceChange': {'Action': 'Add', 'LogicalResourceId': key,
                                      'ResourceType': value}} for key, value in readback.TYPES.items()]}
        self.stack = {'StackId': self.scope['stackArn'], 'StackName': readback.STACK, 'StackStatus': 'REVIEW_IN_PROGRESS'}
        self.template = {'TemplateBody': 'fixture bucket template', 'StagesAvailable': ['Original', 'Processed']}
        self.calls = []

    def fixture(self, service, action, *args):
        self.calls.append((service, action, *args))
        if service == 'cloudformation':
            resources = [{'LogicalResourceId': key, 'ResourceType': value, 'ResourceStatus': 'CREATE_COMPLETE',
                          'PhysicalResourceId': readback.BUCKET} for key, value in readback.TYPES.items()
                         ] if self.stack['StackStatus'] == 'CREATE_COMPLETE' else []
            return {'describe-change-set': self.preview, 'get-template': self.template, 'describe-stacks': {'Stacks': [self.stack]},
                    'list-stack-resources': {'StackResourceSummaries': resources}}[action]
        self.assertEqual((service, *args[:4]), ('s3api', '--bucket', readback.BUCKET, '--expected-bucket-owner', readback.ACCOUNT))
        if action == 'head-object':
            self.assertEqual(args[-2:], ('--checksum-mode', 'ENABLED'))
            package = next(package for package in self.scope['packages'].values() if package['objectKey'] == args[5])
            return {'ChecksumSHA256': package['checksumSha256Base64'], 'ContentLength': package['sizeBytes'],
                    'VersionId': args[7], 'ChecksumType': 'FULL_OBJECT', 'ServerSideEncryption': 'AES256'}
        arn = 'arn:aws:s3:::' + readback.BUCKET
        return {
            'get-bucket-location': {'LocationConstraint': None},
            'get-public-access-block': {'PublicAccessBlockConfiguration': readback.PUBLIC_BLOCK},
            'get-bucket-policy-status': {'PolicyStatus': {'IsPublic': False}},
            'get-bucket-ownership-controls': {'OwnershipControls': {'Rules': [{'ObjectOwnership': 'BucketOwnerEnforced'}]}},
            'get-bucket-versioning': {'Status': 'Enabled'},
            'get-bucket-encryption': {'ServerSideEncryptionConfiguration': {'Rules': [
                {'ApplyServerSideEncryptionByDefault': {'SSEAlgorithm': 'AES256'}}]}},
            'get-bucket-policy': {'Policy': json.dumps({'Version': '2012-10-17', 'Statement': [
                {'Sid': 'RequireTLS', 'Effect': 'Deny', 'Principal': '*', 'Action': 's3:*', 'Resource': [arn, arn + '/*'],
                 'Condition': {'Bool': {'aws:SecureTransport': 'false'}}}]})},
        }[action]

    def test_preview_pins_exact_resources_and_template_bytes(self):
        self.assertEqual(readback.preview(self.fixture, self.scope)['status'], 'BUCKET_PREVIEW_MATCHES')
        self.template['TemplateBody'] += '\n'
        with self.assertRaisesRegex(ValueError, 'template bytes differ'):
            readback.preview(self.fixture, self.scope)
        self.preview['Changes'][0]['ResourceChange']['Action'] = 'Modify'
        with self.assertRaisesRegex(ValueError, 'Unreviewed resource action'):
            readback.preview(self.fixture, self.scope)

    def test_bucket_attests_controls_and_only_exact_object_versions(self):
        self.stack.update({'StackStatus': 'CREATE_COMPLETE', 'Outputs': [{'OutputKey': 'CodeBucket', 'OutputValue': readback.BUCKET}]})
        self.assertEqual(readback.bucket(self.fixture, self.scope)['status'], 'BUCKET_CONTROLS_MATCH')
        self.assertFalse(any(call[1] == 'head-object' for call in self.calls))
        versions = {'install': 'version-one', 'writer': 'version-two'}
        result = readback.bucket(self.fixture, self.scope, versions)
        self.assertEqual(result['status'], 'BUCKET_AND_OBJECTS_MATCH')
        self.assertEqual({key: value['versionId'] for key, value in result['objects'].items()}, versions)

        def wrong_version(service, action, *args):
            result = self.fixture(service, action, *args)
            return {**result, 'VersionId': 'different'} if action == 'head-object' else result

        with self.assertRaisesRegex(ValueError, 'Uploaded object does not match'):
            readback.bucket(wrong_version, self.scope, versions)
        def public_policy(service, action, *args):
            result = self.fixture(service, action, *args)
            return {'PolicyStatus': {'IsPublic': True}} if action == 'get-bucket-policy-status' else result

        with self.assertRaisesRegex(ValueError, 'public access is not fully blocked'):
            readback.bucket(public_policy, self.scope, versions)
        with self.assertRaisesRegex(ValueError, 'Supply exact S3 version IDs'):
            readback.bucket(self.fixture, self.scope, {'install': 'null', 'writer': 'version-two'})

    def test_local_manifest_pins_package_bytes_and_bucket_template(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            template = root / 'base-ledger-artifacts.yaml'
            template.write_bytes(b'fixture bucket template')
            review = {'account': readback.ACCOUNT, 'region': readback.REGION, **self.scope,
                      'originalAwsTemplateSha256': self.scope['bucketTemplateSha256'], 'stackStatus': 'REVIEW_IN_PROGRESS',
                      'executionStatus': 'AVAILABLE', 'physicalResourceCount': 0}
            manifest = {'awsAccount': readback.ACCOUNT, 'region': readback.REGION, 'targetBucket': readback.BUCKET,
                        'bucketTemplateSha256': self.scope['bucketTemplateSha256'], 'packages': []}
            for component, deployment in readback.COMPONENTS.items():
                (root / deployment).write_bytes(b'fixture deployment template')
                name, payload = f'orio-{component}-fixture.zip', component.encode()
                (root / name).write_bytes(payload)
                checksum = base64.b64encode(sha256(payload).digest()).decode()
                manifest['packages'].append({'component': component, 'deploymentTemplate': deployment, 'localArtifact': name,
                    'deploymentTemplateSha256': sha256(b'fixture deployment template').hexdigest(), 'sizeBytes': len(payload),
                    'objectKey': f'base-ledger-{component}/{sha256(payload).hexdigest()}.zip', 'checksumSha256Base64': checksum,
                    's3ObjectVersion': None, 'knownDeploymentParameters': {'ArtifactBucket': readback.BUCKET,
                    'ArtifactSha256': sha256(payload).hexdigest(), 'CodeSha256': checksum}})
            (root / 'manifest.json').write_text(json.dumps(manifest), encoding='utf-8')
            (root / 'review.json').write_text(json.dumps(review), encoding='utf-8')
            paths = [root / 'manifest.json', root / 'review.json']
            args = [value for path in paths for value in (path, sha256(path.read_bytes()).hexdigest())] + [root]
            verified = readback.load_review(*args)
            self.assertEqual(set(verified['packages']), {'install', 'writer'})
            (root / 'orio-writer-fixture.zip').write_bytes(b'wrong package')
            with self.assertRaisesRegex(ValueError, 'Pinned file differs'):
                readback.load_review(*args)


if __name__ == '__main__':
    unittest.main()
