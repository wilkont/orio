from copy import deepcopy
from pathlib import Path
import unittest

from cfnlint.decode import decode
import verify_base_wallet_gas_paused_deployment as verifier


class PausedWalletGasAwsReadbackTest(unittest.TestCase):
    def setUp(self):
        self.template, errors = decode(str(Path(__file__).with_name(verifier.TEMPLATE)))
        self.assertFalse(errors)
        self.scope = {'expectedResources': {name: item['Type'] for name, item in self.template['Resources'].items()}}
        self.stack = verifier.CFN_ARN + 'stack/' + verifier.STACK_NAME + '/01000000-0000-0000-0000-000000000001'
        self.change = verifier.CFN_ARN + 'changeSet/orio-base-wallet-gas-paused-fixture/01000000-0000-0000-0000-000000000002'
        self.parameters = {'IssuerCodeSha256': 'issuer-digest', 'StagerCodeSha256': 'stager-digest'}
        self.parameter_list = [{'ParameterKey': key, 'ParameterValue': value} for key, value in self.parameters.items()]

    def test_preview_matches_only_exact_unexecuted_resource_additions(self):
        preview = {'ChangeSetId': self.change, 'StackId': self.stack, 'Status': 'CREATE_COMPLETE',
                   'ExecutionStatus': 'AVAILABLE', 'Capabilities': ['CAPABILITY_NAMED_IAM'], 'Parameters': self.parameter_list,
                   'Changes': [{'Type': 'Resource', 'ResourceChange': {'Action': 'Add', 'ResourceType': kind, 'LogicalResourceId': name}}
                               for name, kind in self.scope['expectedResources'].items()]}
        rendered = {'Original': self.template}
        physical = []

        def aws(service, action, *_args):
            self.assertEqual(service, 'cloudformation')
            if action == 'describe-change-set':
                return preview
            if action == 'get-template':
                return {'StagesAvailable': ['Original'], 'TemplateBody': rendered['Original']}
            if action == 'describe-stacks':
                return {'Stacks': [{'StackId': self.stack, 'StackName': verifier.STACK_NAME, 'StackStatus': 'REVIEW_IN_PROGRESS'}]}
            if action == 'list-stack-resources':
                return {'StackResourceSummaries': physical}
            self.fail(f'Unexpected AWS call {action}')

        self.assertEqual(verifier.verify_preview(aws, self.scope, self.template, self.parameters, self.stack, self.change),
                         'PAUSED_CHANGE_SET_MATCHES')
        rendered['Original'] = deepcopy(self.template)
        rendered['Original']['Resources']['Stager']['Properties']['ReservedConcurrentExecutions'] = 1
        with self.assertRaisesRegex(ValueError, 'template differs'):
            verifier.verify_preview(aws, self.scope, self.template, self.parameters, self.stack, self.change)
        rendered['Original'] = self.template
        preview['Changes'][0]['ResourceChange']['Action'] = 'Modify'
        with self.assertRaisesRegex(ValueError, 'unexpected action'):
            verifier.verify_preview(aws, self.scope, self.template, self.parameters, self.stack, self.change)

    def test_versioned_object_requires_private_bucket_and_exact_full_checksum(self):
        versions = {'issuer': 'issuer-version', 'stager': 'stager-version'}
        self.scope['packages'] = {key: {'objectKey': f'{key}.zip', 'sizeBytes': 10, 'checksumSha256Base64': f'{key}-hash'}
                                  for key in versions}
        overrides = {}

        def aws(service, action, *args):
            self.assertEqual(service, 's3api')
            self.assertEqual(args[:4], ('--bucket', verifier.BUCKET, '--expected-bucket-owner', verifier.ACCOUNT))
            if action in overrides:
                return overrides[action]
            if action == 'get-public-access-block':
                return {'PublicAccessBlockConfiguration': dict.fromkeys(
                    ('BlockPublicAcls', 'IgnorePublicAcls', 'BlockPublicPolicy', 'RestrictPublicBuckets'), True)}
            if action == 'get-bucket-policy-status':
                return {'PolicyStatus': {'IsPublic': False}}
            if action == 'get-bucket-versioning':
                return {'Status': 'Enabled'}
            if action == 'get-bucket-ownership-controls':
                return {'OwnershipControls': {'Rules': [{'ObjectOwnership': 'BucketOwnerEnforced'}]}}
            if action == 'head-object':
                component = args[5].removesuffix('.zip')
                self.assertEqual(args[6:], ('--version-id', versions[component], '--checksum-mode', 'ENABLED'))
                return {'VersionId': versions[component], 'ContentLength': 10, 'ChecksumSHA256': f'{component}-hash',
                        'ServerSideEncryption': 'AES256', 'ChecksumType': 'FULL_OBJECT'}
            self.fail(f'Unexpected AWS call {action}')

        verifier.verify_objects(aws, self.scope, versions)
        overrides['head-object'] = {'VersionId': versions['issuer'], 'ContentLength': 10, 'ChecksumSHA256': 'issuer-hash',
                                    'ServerSideEncryption': 'AES256', 'ChecksumType': 'COMPOSITE'}
        with self.assertRaisesRegex(ValueError, 'S3 object differs'):
            verifier.verify_objects(aws, self.scope, versions)
        overrides['get-bucket-policy-status'] = {'PolicyStatus': {'IsPublic': True}}
        with self.assertRaisesRegex(ValueError, 'not private'):
            verifier.verify_objects(aws, self.scope, versions)

    def test_deployed_versions_require_zero_concurrency_and_exact_role_grants(self):
        functions = self.template['Resources']
        arns = {key: f'arn:aws:lambda:{verifier.REGION}:{verifier.ACCOUNT}:function:{name}' for key, name in verifier.COMPONENTS.items()}
        outputs = {key.capitalize() + 'VersionArn': arn + ':1' for key, arn in arns.items()}
        physical = {}
        for component, name in verifier.COMPONENTS.items():
            logical = component.capitalize()
            physical[logical] = name
            physical[logical + 'Version'] = outputs[logical + 'VersionArn']
            physical[logical + 'Role'] = functions[logical + 'Role']['Properties']['RoleName']
            physical[logical + 'Logs'] = functions[logical + 'Logs']['Properties']['LogGroupName']
        overrides = {}
        stack_status = 'CREATE_COMPLETE'

        def aws(service, action, *args, **kwargs):
            if (service, action) in overrides:
                return overrides[(service, action)]
            if action == 'describe-stacks':
                return {'Stacks': [{'StackId': self.stack, 'StackName': verifier.STACK_NAME, 'StackStatus': stack_status,
                                    'Parameters': self.parameter_list,
                                    'Outputs': [{'OutputKey': key, 'OutputValue': value} for key, value in outputs.items()]}]}
            if action == 'get-template':
                return {'StagesAvailable': ['Original'], 'TemplateBody': self.template}
            if action == 'list-stack-resources':
                return {'StackResourceSummaries': [{'LogicalResourceId': name, 'ResourceType': kind,
                                                   'ResourceStatus': 'CREATE_COMPLETE', 'PhysicalResourceId': physical[name]}
                                                  for name, kind in self.scope['expectedResources'].items()]}
            component = 'issuer' if 'approval' in args[1] else 'stager'
            logical = component.capitalize()
            role = functions[logical + 'Role']['Properties']
            if action == 'get-function-configuration':
                qualifier = args[3]
                expected = functions[logical]['Properties']
                return {**{key: expected[key] for key in ('Runtime', 'Handler', 'Environment', 'Architectures', 'MemorySize', 'Timeout')},
                        'FunctionArn': arns[component] if qualifier == '$LATEST' else outputs[logical + 'VersionArn'],
                        'Version': qualifier, 'State': 'Active', 'CodeSha256': self.parameters[logical + 'CodeSha256'],
                        'Role': f'arn:aws:iam::{verifier.ACCOUNT}:role/{role["RoleName"]}'}
            if action == 'get-policy':
                self.assertTrue(kwargs.get('absent'))
                return None
            if action == 'get-function-concurrency':
                return {'ReservedConcurrentExecutions': 0}
            if action in ('list-aliases', 'list-function-url-configs', 'list-event-source-mappings', 'list-attached-role-policies'):
                return {key: [] for key in ('Aliases', 'FunctionUrlConfigs', 'EventSourceMappings', 'AttachedPolicies')}
            if action == 'get-role':
                return {'Role': {'AssumeRolePolicyDocument': role['AssumeRolePolicyDocument']}}
            if action == 'list-role-policies':
                return {'PolicyNames': [role['Policies'][0]['PolicyName']]}
            if action == 'get-role-policy':
                return {'PolicyDocument': role['Policies'][0]['PolicyDocument']}
            self.fail(f'Unexpected AWS call {action}')

        self.assertEqual(verifier.verify_deployed(aws, self.scope, self.template, self.parameters, self.stack),
                         'PAUSED_LAMBDA_VERSIONS_MATCH')
        stack_status = 'UPDATE_COMPLETE'
        self.assertEqual(verifier.verify_deployed(aws, self.scope, self.template, self.parameters, self.stack),
                         'PAUSED_LAMBDA_VERSIONS_MATCH')
        stack_status = 'UPDATE_IN_PROGRESS'
        with self.assertRaisesRegex(ValueError, 'Stack state'):
            verifier.verify_deployed(aws, self.scope, self.template, self.parameters, self.stack)
        stack_status = 'UPDATE_COMPLETE'
        overrides[('lambda', 'get-function-concurrency')] = {'ReservedConcurrentExecutions': 1}
        with self.assertRaisesRegex(ValueError, 'concurrency'):
            verifier.verify_deployed(aws, self.scope, self.template, self.parameters, self.stack)
        overrides.clear()
        overrides[('iam', 'list-role-policies')] = {'PolicyNames': ['ExtraSigningPolicy']}
        with self.assertRaisesRegex(ValueError, 'inline policy'):
            verifier.verify_deployed(aws, self.scope, self.template, self.parameters, self.stack)
        overrides.clear()
        overrides[('lambda', 'get-policy')] = {'Policy': 'unexpected-invocation-grant'}
        with self.assertRaisesRegex(ValueError, 'invocation policy'):
            verifier.verify_deployed(aws, self.scope, self.template, self.parameters, self.stack)
