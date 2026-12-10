from hashlib import sha256
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from cfnlint.decode import decode
import prepare_base_wallet_gas_readback_deployment as review


class WalletGasReadbackDeploymentTest(unittest.TestCase):
    def test_readback_updates_only_pinned_workloads_and_versions(self):
        template = Path(__file__).with_name(review.TEMPLATE)
        paused, errors = decode(str(template))
        self.assertFalse(errors)
        subnet_a, subnet_b, group = 'subnet-' + '1' * 17, 'subnet-' + '2' * 17, 'sg-' + '3' * 17
        with TemporaryDirectory() as directory:
            configuration = Path(directory) / 'release.json'
            config = {'databaseHost': 'fixture', 'archiveScope': {}, 'canary': {}}
            configuration.write_bytes(json.dumps(config).encode())
            digest = sha256(configuration.read_bytes()).hexdigest()
            readback = review.render_readback(template, configuration, subnet_a, subnet_b, group)
            with self.assertRaisesRegex(ValueError, 'two verified wallet subnet'):
                review.render_readback(template, configuration, subnet_a, subnet_a, group)
            configuration.write_text(json.dumps({**config, 'keyArn': 'fixture-key'}), encoding='utf-8')
            with self.assertRaisesRegex(ValueError, 'Only the wallet gas diagnostic'):
                review.render_readback(template, configuration, subnet_a, subnet_b, group)
        self.assertEqual(readback['Parameters'], paused['Parameters'])
        self.assertEqual(readback['Conditions'], paused['Conditions'])
        self.assertEqual(readback['Outputs'], paused['Outputs'])
        self.assertEqual(set(readback['Resources']), set(paused['Resources']))
        for component, name in review.COMPONENTS.items():
            logical = component.capitalize()
            function = readback['Resources'][logical]['Properties']
            version = readback['Resources'][logical + 'Version']['Properties']
            self.assertEqual(function['Code'], paused['Resources'][logical]['Properties']['Code'])
            self.assertEqual(version['CodeSha256'], {'Ref': logical + 'CodeSha256'})
            self.assertIn(digest, version['Description'])
            self.assertEqual(function['Role'], f'arn:aws:iam::{review.ACCOUNT}:role/{name}-runtime')
            self.assertEqual(function['ReservedConcurrentExecutions'], 1)
            self.assertEqual(function['VpcConfig'], {'SubnetIds': [subnet_a, subnet_b], 'SecurityGroupIds': [group],
                                                    'Ipv6AllowedForDualStack': False})
            self.assertEqual(function['Environment']['Variables'], {
                'ORIO_WALLET_GAS_MODE': 'READBACK', 'ORIO_WALLET_GAS_CONFIGURATION_SHA256': digest,
                'ORIO_WALLET_GAS_RPC_FIRST': 'https://base-rpc-primary.orio.io/',
                'ORIO_WALLET_GAS_RPC_SECOND': 'https://base-rpc-secondary.orio.io/',
            })
            for suffix in ('Role', 'Logs'):
                self.assertEqual(readback['Resources'][logical + suffix], paused['Resources'][logical + suffix])
