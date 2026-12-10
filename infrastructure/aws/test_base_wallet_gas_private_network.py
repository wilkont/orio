from base64 import b64encode
from hashlib import sha256
from ipaddress import ip_network
import json
from pathlib import Path
import unittest

from cfnlint.decode import decode
import check_base_wallet_gas_network as network


class WalletGasPrivateNetworkTest(unittest.TestCase):
    directory = Path(__file__).parent

    def test_subnets_and_routes_are_isolated_from_existing_ledgers(self):
        template, errors = decode(str(self.directory / 'base-wallet-gas-private-network.yaml'))
        foundation, foundation_errors = decode(str(self.directory / 'base-ledger-production-foundation.yaml'))
        self.assertFalse(errors or foundation_errors)
        resources = template['Resources']
        self.assertTrue(all(resource['Condition'] == 'Target' for resource in resources.values()))
        self.assertFalse({'AWS::EC2::Route', 'AWS::EC2::InternetGateway', 'AWS::EC2::NatGateway',
                          'AWS::Lambda::Function', 'AWS::IAM::Role', 'AWS::KMS::Key'} &
                         {r['Type'] for r in resources.values()})
        existing = [ip_network(r['Properties']['CidrBlock']) for r in foundation['Resources'].values()
                    if r['Type'] == 'AWS::EC2::Subnet']
        new = [r['Properties'] for r in resources.values() if r['Type'] == 'AWS::EC2::Subnet']
        self.assertEqual(len(new), 2)
        for subnet in new:
            self.assertFalse(subnet['MapPublicIpOnLaunch'])
            subnet_range = ip_network(subnet['CidrBlock'])
            self.assertTrue(subnet_range.subnet_of(ip_network('10.79.0.0/24')))
            self.assertTrue(all(not subnet_range.overlaps(block) for block in existing))
        self.assertNotEqual(new[0]['AvailabilityZone'], new[1]['AvailabilityZone'])
        self.assertFalse(ip_network(new[0]['CidrBlock']).overlaps(ip_network(new[1]['CidrBlock'])))
        self.assertEqual([r['Properties']['RouteTableId'] for r in resources.values()
                          if r['Type'] == 'AWS::EC2::SubnetRouteTableAssociation'], [{'Ref': 'WalletRoutes'}] * 2)
        self.assertEqual(resources['ProofArchiveEndpoint']['Properties']['RouteTableIds'], [{'Ref': 'WalletRoutes'}])

    def test_endpoint_policies_scope_read_and_signature_paths_to_distinct_identities(self):
        template, errors = decode(str(self.directory / 'base-wallet-gas-private-network.yaml'))
        self.assertFalse(errors)
        resources = template['Resources']
        issuer = 'arn:aws:iam::720232346199:role/orio-base-wallet-gas-approval-prod-runtime'
        stager = 'arn:aws:iam::720232346199:role/orio-base-wallet-gas-stage-prod-runtime'
        gateway = resources['ProofArchiveEndpoint']['Properties']
        self.assertEqual((gateway['VpcEndpointType'], gateway['ServiceName']), ('Gateway', 'com.amazonaws.us-east-1.s3'))
        [read] = gateway['PolicyDocument']['Statement']
        self.assertEqual(read['Action'], 's3:GetObjectVersion')
        self.assertEqual(read['Resource'], 'arn:aws:s3:::orio-base-wallet-admission-720232346199-useast1/proof/*')
        self.assertEqual(read['Condition'], {'ArnEquals': {'aws:PrincipalArn': [issuer, stager]}})
        approval = resources['ApprovalKeyEndpoint']['Properties']
        self.assertEqual((approval['VpcEndpointType'], approval['ServiceName'], approval['PrivateDnsEnabled']),
                         ('Interface', 'com.amazonaws.us-east-1.kms', True))
        inspect, sign = approval['PolicyDocument']['Statement']
        self.assertEqual((inspect['Action'], sign['Action']), ('kms:GetPublicKey', 'kms:Sign'))
        for statement in (inspect, sign):
            self.assertEqual(statement['Resource'], {'Ref': 'ApprovalKeyArn'})
            self.assertEqual(statement['Condition']['ArnEquals'], {'aws:PrincipalArn': issuer})
        self.assertEqual(sign['Condition']['StringEquals'], {'kms:SigningAlgorithm': 'ED25519_SHA_512'})
        self.assertEqual(resources['ApprovalEndpointIngress']['Properties']['SourceSecurityGroupId'], {'Ref': 'ApprovalIssuerGroup'})
        self.assertEqual(resources['WalletRuntimeGroup']['Properties']['SecurityGroupEgress'], [
            {'IpProtocol': 'tcp', 'FromPort': 5432, 'ToPort': 5432, 'DestinationSecurityGroupId': {'Ref': 'DatabaseGroup'}},
            {'IpProtocol': 'tcp', 'FromPort': 443, 'ToPort': 443, 'DestinationSecurityGroupId': {'Ref': 'RpcEndpointGroup'}},
            {'IpProtocol': 'tcp', 'FromPort': 443, 'ToPort': 443, 'DestinationPrefixListId': {'Ref': 'S3PrefixListId'}},
        ])

    def test_preflight_refuses_overlaps_conflicting_dns_and_wrong_key_type(self):
        vpc, db_group, rpc_group = 'vpc-12345678', 'sg-12345678', 'sg-87654321'
        key = 'arn:aws:kms:us-east-1:720232346199:key/11111111-1111-1111-1111-111111111111'
        subnets = [{'CidrBlock': '10.79.0.96/27'}]
        endpoints = [{'VpcId': vpc, 'VpcEndpointId': 'vpce-' + digit * 17, 'VpcEndpointType': 'Interface',
                      'PrivateDnsEnabled': True, 'State': 'available', 'Groups': [{'GroupId': rpc_group}],
                      'ServiceName': 'com.amazonaws.vpce.us-east-1.vpce-svc-' + digit * 17} for digit in '12']
        key_metadata = {'Arn': key, 'AWSAccountId': network.ACCOUNT, 'KeySpec': 'ECC_NIST_EDWARDS25519',
                        'KeyUsage': 'SIGN_VERIFY', 'KeyManager': 'CUSTOMER', 'KeyState': 'Disabled',
                        'Enabled': False, 'Origin': 'AWS_KMS', 'MultiRegion': False}
        alias_metadata = {'Arn': key}
        policy = {'Statement': [
            {'Sid': sid, 'Effect': 'Deny', 'Principal': '*', 'Action': actions, 'Resource': '*'}
            for sid, actions in (('DenyAllSigningWhilePaused', 'kms:Sign'),
                                 ('DenyVerificationAndGrantDelegation', ['kms:Verify', 'kms:CreateGrant']))
        ]}
        grants = []
        public_der = bytes.fromhex('302a300506032b6570032100') + bytes(range(32))
        replies = {
            ('sts', 'get-caller-identity'): {'Account': network.ACCOUNT},
            ('ec2', 'describe-vpcs'): {'Vpcs': [{'VpcId': vpc, 'OwnerId': network.ACCOUNT,
                                                'CidrBlock': network.VPC_NETWORK, 'State': 'available'}]},
            ('ec2', 'describe-subnets'): {'Subnets': subnets},
            ('ec2', 'describe-security-groups'): {'SecurityGroups': [
                {'GroupId': group, 'VpcId': vpc, 'OwnerId': network.ACCOUNT} for group in (db_group, rpc_group)]},
            ('ec2', 'describe-vpc-endpoints'): {'VpcEndpoints': endpoints},
            ('ec2', 'describe-managed-prefix-lists'): {'PrefixLists': [{'PrefixListId': 'pl-12345678', 'OwnerId': 'AWS',
                                                                       'AddressFamily': 'IPv4', 'State': 'create-complete'}]},
            ('rds', 'describe-db-instances'): {'DBInstances': [{
                'DBInstanceArn': f'arn:aws:rds:us-east-1:{network.ACCOUNT}:db:orio-base-ledger-prod',
                'DBSubnetGroup': {'VpcId': vpc}, 'Engine': 'postgres', 'PubliclyAccessible': False,
                'IAMDatabaseAuthenticationEnabled': True, 'StorageEncrypted': True,
                'VPCSecurityGroups': [{'VpcSecurityGroupId': db_group, 'Status': 'active'}],
            }]},
            ('kms', 'describe-key'): {'KeyMetadata': key_metadata},
            ('kms', 'list-resource-tags'): {'Tags': [
                {'TagKey': 'Purpose', 'TagValue': 'orio-base-wallet-gas-admission'}]},
            ('kms', 'list-grants'): {'Grants': grants},
            ('kms', 'get-public-key'): {
                'KeyId': key, 'KeySpec': 'ECC_NIST_EDWARDS25519', 'KeyUsage': 'SIGN_VERIFY',
                'SigningAlgorithms': ['ED25519_SHA_512'], 'PublicKey': b64encode(public_der).decode(),
            },
        }

        def aws(service, action, *args):
            if action == 'describe-vpc-attribute':
                return {'EnableDnsSupport': {'Value': True}, 'EnableDnsHostnames': {'Value': True}}
            if action == 'describe-key' and args[-1] == network.APPROVAL_ALIAS:
                return {'KeyMetadata': alias_metadata}
            if action == 'get-key-policy':
                return {'Policy': json.dumps(policy)}
            return replies[(service, action)]

        report = network.preflight(aws, vpc, db_group, rpc_group, key)
        self.assertEqual(report['deploymentParameters']['S3PrefixListId'], 'pl-12345678')
        self.assertEqual(report['approvalKeyState'], 'Disabled')
        self.assertEqual(report['approvalPublicKeyDerSha256'], sha256(public_der).hexdigest())
        self.assertFalse(report['awsMutations'])
        subnets.append({'CidrBlock': '10.79.0.128/28'})
        with self.assertRaisesRegex(ValueError, 'overlap'):
            network.preflight(aws, vpc, db_group, rpc_group, key)
        subnets.pop()
        endpoints.append({'ServiceName': 'com.amazonaws.us-east-1.kms', 'PrivateDnsEnabled': True, 'State': 'pending'})
        with self.assertRaisesRegex(ValueError, 'already owns private DNS'):
            network.preflight(aws, vpc, db_group, rpc_group, key)
        endpoints.pop()
        key_metadata['Enabled'] = True
        with self.assertRaisesRegex(ValueError, 'must be disabled'):
            network.preflight(aws, vpc, db_group, rpc_group, key)
        key_metadata['Enabled'] = False
        alias_metadata['Arn'] = 'wrong'
        with self.assertRaisesRegex(ValueError, 'alias points to a different key'):
            network.preflight(aws, vpc, db_group, rpc_group, key)
        alias_metadata['Arn'] = key
        grants.append({'GrantId': 'unexpected'})
        with self.assertRaisesRegex(ValueError, 'has grants'):
            network.preflight(aws, vpc, db_group, rpc_group, key)
        grants.clear()
        policy['Statement'][0]['Principal'] = {'AWS': 'arn:aws:iam::720232346199:root'}
        with self.assertRaisesRegex(ValueError, 'signing or grant denial differs'):
            network.preflight(aws, vpc, db_group, rpc_group, key)
        policy['Statement'][0]['Principal'] = '*'
        key_metadata['KeySpec'] = 'ECC_SECG_P256K1'
        with self.assertRaisesRegex(ValueError, 'reviewed Ed25519 scope'):
            network.preflight(aws, vpc, db_group, rpc_group, key)
