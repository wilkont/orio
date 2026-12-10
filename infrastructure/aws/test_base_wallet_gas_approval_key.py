from pathlib import Path
import unittest

from cfnlint.decode import decode


class WalletGasApprovalKeyTest(unittest.TestCase):
    def setUp(self):
        self.template = self.load('base-wallet-gas-approval-key.yaml')
        self.key = self.template['Resources']['WalletGasApprovalKey']
        self.properties = self.key['Properties']

    def load(self, filename):
        template, errors = decode(str(Path(__file__).with_name(filename)))
        self.assertFalse(errors)
        return template

    def policy(self, settlement):
        statements = {}
        for statement in self.properties['KeyPolicy']['Statement']:
            if 'Fn::If' in statement:
                condition, enabled, disabled = statement['Fn::If']
                self.assertEqual(condition, 'SettlementScope')
                statement = enabled if settlement else disabled
            if statement != {'Ref': 'AWS::NoValue'}:
                statements[statement['Sid']] = statement
        return statements

    def test_default_is_disabled_with_an_unconditional_signing_denial(self):
        self.assertEqual(self.template['Parameters']['AccessPhase']['Default'], 'paused')
        self.assertEqual(self.properties['Enabled'], {'Fn::If': ['SettlementScope', True, False]})
        self.assertEqual(self.properties['KeySpec'], 'ECC_NIST_EDWARDS25519')
        self.assertEqual(self.properties['KeyUsage'], 'SIGN_VERIFY')
        self.assertFalse(self.properties['BypassPolicyLockoutSafetyCheck'])
        self.assertFalse(self.properties['MultiRegion'])
        self.assertEqual(self.key['DeletionPolicy'], 'Retain')
        self.assertEqual(self.key['UpdateReplacePolicy'], 'Retain')
        self.assertTrue(all(resource['Condition'] == 'Target' for resource in self.template['Resources'].values()))
        policy = self.policy(settlement=False)
        self.assertEqual(policy['DenyAllSigningWhilePaused'], {
            'Sid': 'DenyAllSigningWhilePaused', 'Effect': 'Deny', 'Principal': '*',
            'Action': 'kms:Sign', 'Resource': '*',
        })
        [admin] = [statement for statement in policy.values() if statement['Effect'] == 'Allow']
        self.assertEqual(admin['Condition']['ArnEquals']['aws:PrincipalArn'], 'arn:aws:iam::720232346199:root')
        self.assertIn('kms:GetPublicKey', admin['Action'])
        self.assertNotIn('kms:Sign', admin['Action'])

    def test_settlement_key_policy_matches_the_private_endpoint_and_runtime_role(self):
        role = self.load('base-wallet-gas-runtime-roles.yaml')['Resources']['ApprovalIssuerRole']['Properties']
        issuer = f'arn:aws:iam::720232346199:role/{role["RoleName"]}'
        policy = self.policy(settlement=True)
        for sid, action, constraints in (
            ('ReadPublicKeyThroughPrivateEndpoint', 'kms:GetPublicKey', {}),
            ('SignRawApprovalThroughPrivateEndpoint', 'kms:Sign',
             {'kms:SigningAlgorithm': 'ED25519_SHA_512', 'kms:MessageType': 'RAW'}),
        ):
            statement = policy[sid]
            self.assertEqual(statement['Effect'], 'Allow')
            self.assertEqual(statement['Action'], action)
            self.assertEqual(statement['Condition'], {
                'ArnEquals': {'aws:PrincipalArn': issuer},
                'StringEquals': {'aws:SourceVpce': {'Ref': 'ApprovalEndpointId'}, **constraints},
            })
        self.assertEqual(policy['DenySigningByOtherPrincipals']['Condition'],
                         {'ArnNotEqualsIfExists': {'aws:PrincipalArn': issuer}})
        self.assertEqual(policy['DenyVerificationAndGrantDelegation']['Action'], ['kms:Verify', 'kms:CreateGrant'])
        self.assertIn('RequireSettlementEndpoint', self.template['Rules'])
