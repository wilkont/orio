import base64
from hashlib import sha256
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from zipfile import ZipFile

from cfnlint.decode import decode
import prepare_base_wallet_gas_paused_deployment as review


class WalletGasPausedDeploymentTest(unittest.TestCase):
    directory = Path(__file__).parent

    def test_versions_are_pinned_and_roles_are_only_for_paused_publication(self):
        template, errors = decode(str(self.directory / review.TEMPLATE))
        self.assertFalse(errors)
        self.assertEqual(template['Conditions']['Target'], {'Fn::And': [
            {'Fn::Equals': [{'Ref': 'AWS::AccountId'}, review.ACCOUNT]},
            {'Fn::Equals': [{'Ref': 'AWS::Region'}, review.REGION]},
        ]})
        resources = template['Resources']
        self.assertEqual(set(resources), {name + suffix for name in ('Issuer', 'Stager')
                                         for suffix in ('', 'Version', 'Role', 'Logs')})
        for component, function_name in review.COMPONENTS.items():
            logical = component.capitalize()
            group = '/aws/lambda/' + function_name
            function = resources[logical]['Properties']
            self.assertEqual(resources[logical]['DependsOn'], logical + 'Logs')
            self.assertEqual(resources[logical + 'Logs']['Properties']['LogGroupName'], group)
            self.assertEqual(function, {
                'FunctionName': function_name, 'Runtime': 'nodejs24.x', 'Architectures': ['x86_64'],
                'Handler': 'index.handler', 'MemorySize': 256, 'Timeout': 30, 'ReservedConcurrentExecutions': 0,
                'Role': {'Fn::GetAtt': [logical + 'Role', 'Arn']},
                'Code': {'S3Bucket': review.BUCKET,
                         'S3Key': {'Fn::Sub': 'base-wallet-gas-' + component + '/${' + logical + 'ArtifactSha256}.zip'},
                         'S3ObjectVersion': {'Ref': logical + 'ArtifactVersion'}},
                'Environment': {'Variables': {'ORIO_WALLET_GAS_MODE': 'PAUSED'}},
            })
            version = resources[logical + 'Version']['Properties']
            self.assertEqual(version['FunctionName'], {'Ref': logical})
            self.assertEqual(version['CodeSha256'], {'Ref': logical + 'CodeSha256'})
            role = resources[logical + 'Role']['Properties']
            self.assertEqual(role['AssumeRolePolicyDocument']['Statement'], [{
                'Effect': 'Allow', 'Principal': {'Service': 'lambda.amazonaws.com'}, 'Action': 'sts:AssumeRole',
            }])
            self.assertNotIn('ManagedPolicyArns', role)
            [policy] = role['Policies']
            allow, deny = policy['PolicyDocument']['Statement']
            self.assertEqual((allow['Effect'], allow['Action'], allow['Resource']),
                             ('Allow', ['logs:CreateLogStream', 'logs:PutLogEvents'],
                              f'arn:aws:logs:{review.REGION}:{review.ACCOUNT}:log-group:{group}:log-stream:*'))
            self.assertEqual(deny['Effect'], 'Deny')
            self.assertEqual(set(deny['Action']), {'kms:*', 'rds:*', 'rds-db:connect', 's3:*', 'secretsmanager:*',
                                                  'lambda:*', 'iam:*', 'sts:AssumeRole*'})
        self.assertTrue(all(resource['Condition'] == 'Target' for resource in resources.values()))

    def test_offline_review_matches_code_only_packages_and_refuses_armed_or_swapped_packages(self):
        with TemporaryDirectory() as output, patch.object(review, 'RDS_CA_SHA256', sha256(b'fixture-ca').hexdigest()):
            directory = Path(output)

            def build(component, configuration=False):
                file = directory / f'{component}-{configuration}.zip'
                lock = b'fixture-lock'
                with ZipFile(file, 'x') as archive:
                    archive.writestr('index.mjs', f"createWalletGasLambda('{component}',process.env,")
                    archive.writestr('package-lock.json', lock)
                    archive.writestr('config/rds-ca.pem', b'fixture-ca')
                    if configuration:
                        archive.writestr('config/release.json', '{}')
                artifact = file.read_bytes()
                checksum = sha256(artifact)
                file.with_name(file.name + '.json').write_text(json.dumps({
                    'kind': 'ORIO_BASE_WALLET_GAS_LAMBDA_BUILD', 'mode': component, 'handler': 'index.handler',
                    'runtime': 'nodejs24.x', 'bytes': len(artifact), 'sha256': checksum.hexdigest(),
                    'codeSha256Base64': base64.b64encode(checksum.digest()).decode(),
                    'lockSha256': sha256(lock).hexdigest(), 'configurationSha256': None,
                    'financialExecutionEnabled': False,
                }), encoding='utf-8')
                return file

            issuer, stager = build('issuer'), build('stager')
            result = review.prepare(issuer, stager, self.directory)
            self.assertEqual(len(result['expectedResources']), 8)
            self.assertIsNone(result['packages']['issuer']['knownDeploymentParameters']['IssuerArtifactVersion'])
            self.assertIsNone(result['packages']['stager']['s3ObjectVersion'])
            self.assertFalse(result['financialExecutionEnabled'])
            with self.assertRaisesRegex(ValueError, 'wrong mode|does not match'):
                review.prepare(stager, issuer, self.directory)
            with self.assertRaisesRegex(ValueError, 'release configuration'):
                review.prepare(issuer, build('stager', configuration=True), self.directory)
