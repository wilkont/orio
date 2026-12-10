from copy import deepcopy
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from zipfile import ZipFile

from cfnlint.decode import decode
import verify_base_wallet_gas_readback as verifier


class VerifyWalletGasReadbackTest(unittest.TestCase):
    def test_proof_archive_rejects_policy_drift_and_bucket_keys(self):
        directory = Path(__file__).parent
        archive, archive_errors = decode(str(directory / 'base-wallet-admission-artifacts.yaml'))
        key, key_errors = decode(str(directory / 'base-wallet-admission-archive-key.yaml'))
        self.assertFalse(archive_errors or key_errors)
        bucket = 'orio-base-wallet-admission-720232346199-useast1'
        key_arn = 'arn:aws:kms:us-east-1:720232346199:key/01234567-0123-0123-0123-0123456789ab'
        scope = {'bucket': bucket, 'encryptionKeyArn': key_arn}
        policy = deepcopy(archive['Resources']['ArchivePolicy']['Properties']['PolicyDocument'])
        bucket_arn = f'arn:aws:s3:::{bucket}'
        insecure, wrong_key, conditional_put = policy['Statement']
        insecure['Resource'] = [bucket_arn, f'{bucket_arn}/*']
        for item in (wrong_key, conditional_put):
            item['Resource'] = item['Resource']['Fn::Sub'].replace('${Archive.Arn}', bucket_arn)
        wrong_key['Condition']['ArnNotEqualsIfExists']['s3:x-amz-server-side-encryption-aws-kms-key-id'] = key_arn
        key_policy = deepcopy(key['Resources']['ArchiveKey']['Properties']['KeyPolicy'])
        key_policy['Statement'] = key_policy['Statement'][:3] + [
            item['Fn::If'][1] for item in key_policy['Statement'][3:] if item['Fn::If'][0] != 'SettlementAccess'
        ]
        for item in key_policy['Statement']:
            context = item.get('Condition', {}).get('StringLike', {})
            if 'kms:EncryptionContext:aws:s3:arn' in context:
                context['kms:EncryptionContext:aws:s3:arn'] = context['kms:EncryptionContext:aws:s3:arn']['Fn::If'][2]
        rule = {
            'BucketKeyEnabled': False,
            'ApplyServerSideEncryptionByDefault': {'SSEAlgorithm': 'aws:kms', 'KMSMasterKeyID': key_arn},
        }
        key_metadata = {
            'Arn': key_arn, 'AWSAccountId': verifier.ACCOUNT, 'KeySpec': 'SYMMETRIC_DEFAULT',
            'KeyUsage': 'ENCRYPT_DECRYPT', 'KeyManager': 'CUSTOMER', 'Origin': 'AWS_KMS', 'KeyState': 'Enabled',
            'Enabled': True, 'MultiRegion': False,
        }

        def aws(service, action, *args):
            if service == 's3api':
                self.assertEqual(args[:4], ('--bucket', bucket, '--expected-bucket-owner', verifier.ACCOUNT))
            return {
                'get-public-access-block': {'PublicAccessBlockConfiguration':
                    dict.fromkeys(('BlockPublicAcls', 'BlockPublicPolicy', 'IgnorePublicAcls', 'RestrictPublicBuckets'), True)},
                'get-bucket-policy-status': {'PolicyStatus': {'IsPublic': False}},
                'get-bucket-versioning': {'Status': 'Enabled'},
                'get-bucket-ownership-controls': {'OwnershipControls': {'Rules': [{'ObjectOwnership': 'BucketOwnerEnforced'}]}},
                'get-bucket-encryption': {'ServerSideEncryptionConfiguration': {'Rules': [rule]}},
                'get-bucket-policy': {'Policy': json.dumps(policy)},
                'describe-key': {'KeyMetadata': key_metadata},
                'get-key-rotation-status': {'KeyRotationEnabled': True},
                'list-grants': {'Grants': []},
                'get-key-policy': {'Policy': json.dumps(key_policy)},
            }[action]

        self.assertEqual(verifier.verify_proof_archive(aws, (archive, key), scope)['encryptionKeyArn'], key_arn)
        key_policy['Statement'].append({'Sid': 'Unexpected', 'Effect': 'Allow'})
        with self.assertRaisesRegex(ValueError, 'Archive key policy differs'):
            verifier.verify_proof_archive(aws, (archive, key), scope)
        key_policy['Statement'].pop()
        policy['Statement'].pop()
        with self.assertRaisesRegex(ValueError, 'bucket policy differs'):
            verifier.verify_proof_archive(aws, (archive, key), scope)
        policy['Statement'].append(conditional_put)
        rule['BucketKeyEnabled'] = True
        with self.assertRaisesRegex(ValueError, 'object-level KMS context differs'):
            verifier.verify_proof_archive(aws, (archive, key), scope)

    def test_only_the_configuration_and_component_pinned_to_the_zip_are_accepted(self):
        config = b'{"fixture":true}\n'
        with TemporaryDirectory() as directory:
            package = Path(directory) / 'issuer.zip'
            with ZipFile(package, 'x') as archive:
                archive.writestr('config/release.json', config)
                archive.writestr('index.mjs', "createWalletGasLambda('issuer',process.env,")
            scope, parameters = verifier.archive_scope(config, {'issuer': (package, 'test-version')})
            self.assertEqual(parameters['IssuerArtifactVersion'], 'test-version')
            self.assertEqual(scope['packages']['issuer']['objectKey'],
                             f'base-wallet-gas-issuer/{parameters["IssuerArtifactSha256"]}.zip')
            with self.assertRaisesRegex(ValueError, 'configuration differs'):
                verifier.archive_scope(b'{"fixture":false}\n', {'issuer': (package, 'test-version')})
            with self.assertRaisesRegex(ValueError, 'package mode differs'):
                verifier.archive_scope(config, {'stager': (package, 'test-version')})

    def test_role_policy_resolves_to_canary_and_denies_signing(self):
        path = Path(__file__).with_name('base-wallet-gas-runtime-roles.yaml')
        template, errors = decode(str(path))
        self.assertFalse(errors)
        parameters = {name: name + '-fixture' for name in template['Parameters']}
        shared = template['Resources']['WalletGasReadPolicy']['Properties']['PolicyDocument']
        shared = verifier.resolve_policy(shared, parameters)
        policy = {statement['Sid']: statement for statement in shared['Statement']}
        resource = policy['ReadExactProofVersionsThroughPrivateEndpoint']['Resource']
        self.assertRegex(resource, r'/proof/[a-f0-9]{64}\.json$')
        self.assertEqual(policy['ReadEncryptedProofChecksumsOnlyThroughRegionalS3']['Condition']['StringLike']
                         ['kms:EncryptionContext:aws:s3:arn'], resource)
        for component in ('ApprovalIssuerRole', 'StagerRole'):
            [role] = template['Resources'][component]['Properties']['Policies']
            statements = verifier.resolve_policy(role['PolicyDocument'], parameters)['Statement']
            self.assertTrue(any(item['Action'] == 'kms:Sign' and item['Effect'] == 'Deny' and item.get('Resource') == '*'
                                and 'Condition' not in item for item in statements))
            self.assertFalse(any(item['Effect'] == 'Allow' and item['Action'] in ('kms:Sign', 'rds-db:connect')
                                 for item in statements))

    def test_published_versions_refuse_a_route_or_configuration_drift(self):
        resources = {}
        parameters = {}
        version_arns = {}
        for component, name in verifier.COMPONENTS.items():
            logical = component.capitalize()
            role = f'arn:aws:iam::{verifier.ACCOUNT}:role/{name}-runtime'
            resources[logical] = {'Properties': {
                'Runtime': 'nodejs24.x', 'Handler': 'index.handler', 'Role': role, 'Architectures': ['x86_64'],
                'Environment': {'Variables': {'ORIO_WALLET_GAS_MODE': 'READBACK'}}, 'Timeout': 30, 'MemorySize': 256,
                'VpcConfig': {'SubnetIds': ['subnet-a', 'subnet-b'], 'SecurityGroupIds': ['sg-a']},
            }}
            parameters[logical + 'CodeSha256'] = f'{logical}-hash'
            version_arns[logical + 'VersionArn'] = f'arn:aws:lambda:{verifier.REGION}:{verifier.ACCOUNT}:function:{name}:2'
        stack = {
            'Outputs': [{'OutputKey': key, 'OutputValue': value} for key, value in version_arns.items()],
            'Parameters': [{'ParameterKey': key, 'ParameterValue': value} for key, value in parameters.items()],
        }
        added_aliases = []
        version_overrides = {}

        def aws(_service, action, *args, **kwargs):
            if action == 'get-function-configuration':
                component = 'Issuer' if 'approval' in args[1] else 'Stager'
                arn = version_arns[component + 'VersionArn']
                return {**resources[component]['Properties'], 'Version': args[3],
                        'FunctionArn': arn if args[3] == '2' else arn.rsplit(':', 1)[0],
                        'CodeSha256': parameters[component + 'CodeSha256'], 'State': 'Active',
                        **(version_overrides if args[3] == '2' else {})}
            return {
                'get-policy': None, 'get-function-concurrency': {'ReservedConcurrentExecutions': 1},
                'list-aliases': {'Aliases': added_aliases}, 'list-function-url-configs': {'FunctionUrlConfigs': []},
                'list-event-source-mappings': {'EventSourceMappings': []},
            }[action]

        with patch.object(verifier, 'stack_state', return_value=stack), patch.object(verifier, 'verify_template'):
            template = {'Resources': resources}
            self.assertEqual(verifier.verify_versions(aws, template, parameters, 'fixture-stack'), version_arns)
            added_aliases.append({'Name': 'unexpected'})
            with self.assertRaisesRegex(ValueError, 'route or trigger'):
                verifier.verify_versions(aws, template, parameters, 'fixture-stack')
            added_aliases.clear()
            version_overrides['CodeSha256'] = 'wrong-hash'
            with self.assertRaisesRegex(ValueError, 'configuration differs'):
                verifier.verify_versions(aws, template, parameters, 'fixture-stack')
