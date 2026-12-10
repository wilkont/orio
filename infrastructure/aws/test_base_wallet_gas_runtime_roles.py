from pathlib import Path
import unittest

from cfnlint.decode import decode


class WalletGasRuntimeRoleTest(unittest.TestCase):
    def setUp(self):
        self.template, errors = decode(str(Path(__file__).with_name('base-wallet-gas-runtime-roles.yaml')))
        self.assertFalse(errors)
        self.resources = self.template['Resources']
        self.issuer = self.resources['ApprovalIssuerRole']['Properties']
        self.stager = self.resources['StagerRole']['Properties']
        self.shared = self.resources['WalletGasReadPolicy']['Properties']['PolicyDocument']['Statement']

    def policy(self, role, phase):
        conditions = {'ReadScope': phase != 'paused', 'SettlementScope': phase == 'settlement'}
        result = []
        for statement in [*role['Policies'][0]['PolicyDocument']['Statement'], *self.shared]:
            if 'Fn::If' in statement:
                condition, enabled, disabled = statement['Fn::If']
                statement = enabled if conditions[condition] else disabled
            if statement != {'Ref': 'AWS::NoValue'}:
                result.append(statement)
        return result

    def test_paused_default_has_log_only_access_and_explicit_signature_denials(self):
        self.assertEqual(self.template['Parameters']['AccessPhase']['Default'], 'paused')
        self.assertEqual(set(self.resources), {'ApprovalIssuerRole', 'StagerRole', 'WalletGasReadPolicy'})
        self.assertTrue(all(resource['Condition'] == 'Target' for resource in self.resources.values()))
        self.assertEqual(self.resources['WalletGasReadPolicy']['Properties']['Roles'],
                         [{'Ref': 'ApprovalIssuerRole'}, {'Ref': 'StagerRole'}])
        for role in (self.issuer, self.stager):
            statements = self.policy(role, 'paused')
            self.assertEqual([item['Action'] for item in statements if item['Effect'] == 'Allow'],
                             [['logs:CreateLogStream', 'logs:PutLogEvents']])
            self.assertTrue(any(item['Action'] == 'kms:Sign' and item['Effect'] == 'Deny'
                                and item.get('Resource') == '*' and not item.get('Condition') for item in statements))
            self.assertNotIn('ManagedPolicyArns', role)

    def test_readback_only_reaches_the_exact_dispatch_login_and_encrypted_proof_archive(self):
        for role in (self.issuer, self.stager):
            permits = {item['Sid']: item for item in self.policy(role, 'readback') if item['Effect'] == 'Allow'}
            self.assertNotIn('SignWalletGasApprovalThroughPrivateEndpoint', permits)
            self.assertNotIn('ConnectOnlyAsWalletGasStager', permits)
            self.assertEqual(permits['ConnectOnlyAsReadOnlyWalletDispatch']['Resource'], {'Fn::Sub':
                'arn:aws:rds-db:us-east-1:720232346199:dbuser:${DatabaseResourceId}/orio_base_wallet_dispatch_reader'})
            archive = permits['ReadExactProofVersionsThroughPrivateEndpoint']
            self.assertEqual(archive['Action'], 's3:GetObjectVersion')
            self.assertEqual(archive['Condition']['StringEquals'], {'aws:SourceVpce': {'Ref': 'ProofEndpointId'}})
            proof_prefix = 'arn:aws:s3:::orio-base-wallet-admission-720232346199-useast1/proof/'
            canary = proof_prefix + '0aa9f373bec3982aee07411b1439a8b39ca3cdfabbefa1130fbc30f606dfd94d.json'
            scope = {'Fn::If': ['SettlementScope', proof_prefix + '*', canary]}
            self.assertEqual(archive['Resource'], scope)
            decrypt = permits['ReadEncryptedProofChecksumsOnlyThroughRegionalS3']
            self.assertEqual(decrypt['Action'], ['kms:Decrypt', 'kms:GenerateDataKey'])
            self.assertEqual(decrypt['Resource'], {'Ref': 'ProofArchiveKeyArn'})
            self.assertEqual(decrypt['Condition']['StringEquals'], {'kms:ViaService': 's3.us-east-1.amazonaws.com'})
            self.assertEqual(decrypt['Condition']['StringLike'], {
                'kms:EncryptionContext:aws:s3:arn': scope})

    def test_settlement_issuer_signs_only_one_raw_key_and_stager_cannot_sign(self):
        issuer = self.policy(self.issuer, 'settlement')
        [sign] = [item for item in issuer if item['Effect'] == 'Allow' and item['Action'] == 'kms:Sign']
        self.assertEqual(sign['Resource'], {'Ref': 'ApprovalKeyArn'})
        self.assertEqual(sign['Condition']['StringEquals'], {
            'aws:SourceVpce': {'Ref': 'ApprovalEndpointId'}, 'kms:SigningAlgorithm': 'ED25519_SHA_512', 'kms:MessageType': 'RAW'})
        self.assertEqual(sign['Condition']['ArnEquals'], {
            'lambda:SourceFunctionArn': 'arn:aws:lambda:us-east-1:720232346199:function:orio-base-wallet-gas-approval-prod'})
        restrictions = {item['Sid']: item for item in issuer if item['Action'] == 'kms:Sign' and item['Effect'] == 'Deny'}
        self.assertEqual(restrictions['DenySigningAgainstOtherKeys']['NotResource'], {'Ref': 'ApprovalKeyArn'})
        for sid, condition, key in (
            ('DenySigningOutsideApprovedEndpoint', 'StringNotEqualsIfExists', 'aws:SourceVpce'),
            ('DenySigningOutsideIssuerFunction', 'ArnNotEqualsIfExists', 'lambda:SourceFunctionArn'),
            ('DenyUnapprovedSigningAlgorithm', 'StringNotEqualsIfExists', 'kms:SigningAlgorithm'),
            ('DenyUnapprovedSigningMessageType', 'StringNotEqualsIfExists', 'kms:MessageType'),
        ):
            self.assertIn(key, restrictions[sid]['Condition'][condition])
        stager = self.policy(self.stager, 'settlement')
        self.assertEqual([item['Effect'] for item in stager if item['Action'] == 'kms:Sign'], ['Deny'])
        self.assertTrue(any(item['Sid'] == 'ConnectOnlyAsWalletGasStager' for item in stager))
        self.assertFalse(any(item['Sid'] == 'ConnectOnlyAsWalletGasStager' for item in issuer))
