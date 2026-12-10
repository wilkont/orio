"""Read-only preflight for the private ORIO wallet gas network."""

import argparse
from base64 import b64decode
from hashlib import sha256
from ipaddress import ip_network
import json
import os
from pathlib import Path
import re
import subprocess


ACCOUNT = '720232346199'
REGION = 'us-east-1'
VPC_NETWORK = '10.79.0.0/24'
WALLET_NETWORKS = ('10.79.0.128/27', '10.79.0.160/27')
TEMPLATE = 'base-wallet-gas-private-network.yaml'
APPROVAL_ALIAS = 'alias/orio-spc-3/base-wallet-gas-approval'
KEY = rf'arn:aws:kms:{REGION}:{ACCOUNT}:key/[a-f0-9]{{8}}(?:-[a-f0-9]{{4}}){{3}}-[a-f0-9]{{12}}'
SERVICE = rf'com.amazonaws.vpce.{re.escape(REGION)}.vpce-svc-[a-f0-9]{{17}}'


def require(condition, message):
    if not condition:
        raise ValueError(message)


def verify_paused_approval_key(aws, key_arn):
    key = aws('kms', 'describe-key', '--key-id', key_arn)['KeyMetadata']
    require((key['Arn'], key['AWSAccountId'], key['KeySpec'], key['KeyUsage'], key['KeyManager'], key['Origin']) ==
            (key_arn, ACCOUNT, 'ECC_NIST_EDWARDS25519', 'SIGN_VERIFY', 'CUSTOMER', 'AWS_KMS')
            and key['MultiRegion'] is False, 'KMS approval key does not match the reviewed Ed25519 scope')
    require(key['KeyState'] == 'Disabled' and key['Enabled'] is False, 'Wallet gas approval key must be disabled')
    alias = aws('kms', 'describe-key', '--key-id', APPROVAL_ALIAS)['KeyMetadata']
    require(alias['Arn'] == key_arn, 'Wallet gas approval alias points to a different key')
    tags = aws('kms', 'list-resource-tags', '--key-id', key_arn)['Tags']
    require({tag['TagKey']: tag['TagValue'] for tag in tags}.get('Purpose') == 'orio-base-wallet-gas-admission',
            'Wallet gas approval key purpose tag differs')
    policy = json.loads(aws('kms', 'get-key-policy', '--key-id', key_arn, '--policy-name', 'default')['Policy'])
    for sid, actions in (('DenyAllSigningWhilePaused', 'kms:Sign'),
                         ('DenyVerificationAndGrantDelegation', ['kms:Verify', 'kms:CreateGrant'])):
        require({'Sid': sid, 'Effect': 'Deny', 'Principal': '*', 'Action': actions, 'Resource': '*'}
                in policy['Statement'], 'Wallet gas approval key signing or grant denial differs')
    require(not aws('kms', 'list-grants', '--key-id', key_arn)['Grants'], 'Wallet gas approval key has grants')
    public_key = aws('kms', 'get-public-key', '--key-id', key_arn)
    require((public_key['KeyId'], public_key['KeySpec'], public_key['KeyUsage']) ==
            (key_arn, 'ECC_NIST_EDWARDS25519', 'SIGN_VERIFY')
            and 'ED25519_SHA_512' in public_key['SigningAlgorithms'], 'Wallet gas public key metadata differs')
    public_key_der = b64decode(public_key['PublicKey'], validate=True)
    require(public_key_der, 'Wallet gas public key response is empty')
    return sha256(public_key_der).hexdigest()


def preflight(aws, vpc, database_group, rpc_group, key_arn):
    require(re.fullmatch(r'vpc-(?:[a-f0-9]{8}|[a-f0-9]{17})', vpc) and re.fullmatch(KEY, key_arn)
            and all(re.fullmatch(r'sg-(?:[a-f0-9]{8}|[a-f0-9]{17})', group) for group in (database_group, rpc_group))
            and database_group != rpc_group, 'Invalid private network identifiers')
    require(aws('sts', 'get-caller-identity').get('Account') == ACCOUNT, 'Unexpected AWS account')
    network, = aws('ec2', 'describe-vpcs', '--vpc-ids', vpc)['Vpcs']
    require((network['VpcId'], network['OwnerId'], network['CidrBlock'], network['State']) ==
            (vpc, ACCOUNT, VPC_NETWORK, 'available'), 'Unexpected private ledger VPC')
    for attribute, response in (('enableDnsSupport', 'EnableDnsSupport'), ('enableDnsHostnames', 'EnableDnsHostnames')):
        require(aws('ec2', 'describe-vpc-attribute', '--vpc-id', vpc, '--attribute', attribute)
                .get(response, {}).get('Value') is True, 'Private ledger VPC DNS is unavailable')
    filters = ('--filters', f'Name=vpc-id,Values={vpc}')
    subnets = aws('ec2', 'describe-subnets', *filters)['Subnets']
    require(all(not ip_network(subnet['CidrBlock']).overlaps(ip_network(target))
                for subnet in subnets for target in WALLET_NETWORKS), 'Wallet subnet ranges overlap existing subnets')
    instance, = aws('rds', 'describe-db-instances', '--db-instance-identifier', 'orio-base-ledger-prod')['DBInstances']
    require(instance['DBInstanceArn'] == f'arn:aws:rds:{REGION}:{ACCOUNT}:db:orio-base-ledger-prod'
            and instance['DBSubnetGroup']['VpcId'] == vpc and instance['Engine'] == 'postgres'
            and instance.get('PubliclyAccessible') is False and instance.get('IAMDatabaseAuthenticationEnabled') is True
            and instance.get('StorageEncrypted') is True
            and instance['VPCSecurityGroups'] == [{'VpcSecurityGroupId': database_group, 'Status': 'active'}],
            'Target database or its exact security group differs')
    groups = aws('ec2', 'describe-security-groups', '--group-ids', database_group, rpc_group)['SecurityGroups']
    require(len(groups) == 2 and {group['GroupId'] for group in groups} == {database_group, rpc_group}
            and all(group['VpcId'] == vpc and group['OwnerId'] == ACCOUNT for group in groups), 'Security groups are outside the ledger VPC')
    endpoints = aws('ec2', 'describe-vpc-endpoints', *filters)['VpcEndpoints']
    existing_kms = f'com.amazonaws.{REGION}.kms'
    require(not any(endpoint['ServiceName'] == existing_kms and endpoint.get('PrivateDnsEnabled') and
                    endpoint['State'] not in {'deleted', 'rejected', 'failed'} for endpoint in endpoints),
            'A KMS endpoint already owns private DNS in this VPC')
    rpc = [endpoint for endpoint in endpoints if rpc_group in {group['GroupId'] for group in endpoint.get('Groups', [])}]
    require(len(rpc) == 2 and len({endpoint['ServiceName'] for endpoint in rpc}) == 2
            and all(endpoint['VpcId'] == vpc and endpoint['VpcEndpointType'] == 'Interface'
                    and endpoint['State'] == 'available' and endpoint.get('PrivateDnsEnabled') is True
                    and re.fullmatch(SERVICE, endpoint['ServiceName']) for endpoint in rpc),
            'Expected two available private Base RPC endpoint services')
    prefix, = aws('ec2', 'describe-managed-prefix-lists', '--filters',
                  f'Name=prefix-list-name,Values=com.amazonaws.{REGION}.s3')['PrefixLists']
    require(prefix['OwnerId'] == 'AWS' and prefix['AddressFamily'] == 'IPv4' and prefix['State'] in {'create-complete', 'modify-complete'},
            'Unexpected regional S3 prefix list')
    public_key_sha256 = verify_paused_approval_key(aws, key_arn)
    return {
        'status': 'WALLET_GAS_PRIVATE_NETWORK_PREFLIGHT_MATCHES',
        'awsAccount': ACCOUNT, 'awsRegion': REGION,
        'deploymentParameters': {'LedgerVpc': vpc, 'DatabaseGroup': database_group, 'RpcEndpointGroup': rpc_group,
                                 'S3PrefixListId': prefix['PrefixListId'], 'ApprovalKeyArn': key_arn},
        'walletSubnets': WALLET_NETWORKS, 'rpcEndpointIds': sorted(endpoint['VpcEndpointId'] for endpoint in rpc),
        'approvalKeyState': 'Disabled', 'approvalPublicKeyDerSha256': public_key_sha256,
        'awsMutations': False, 'financialExecutionEnabled': False,
    }


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('vpc')
    cli.add_argument('database_group')
    cli.add_argument('rpc_group')
    cli.add_argument('approval_key_arn')
    cli.add_argument('new_report', type=Path)
    args = cli.parse_args()

    def aws(*cli_args):
        result = subprocess.run(['aws', *cli_args, '--region', REGION, '--output', 'json', '--no-cli-pager', '--no-cli-auto-prompt'],
                                stdin=subprocess.DEVNULL, capture_output=True, timeout=20,
                                env={**os.environ, 'AWS_IGNORE_CONFIGURED_ENDPOINT_URLS': 'true', 'AWS_MAX_ATTEMPTS': '1'})
        require(result.returncode == 0 and 0 < len(result.stdout) <= 262_144, 'AWS read failed or returned oversized data')
        return json.loads(result.stdout)

    try:
        require(not args.new_report.exists() and args.new_report.suffix == '.json', 'Supply a new JSON report path')
        report = preflight(aws, args.vpc, args.database_group, args.rpc_group, args.approval_key_arn)
        report['templateSha256'] = sha256(Path(__file__).with_name(TEMPLATE).read_bytes()).hexdigest()
        with args.new_report.open('x', encoding='utf-8') as file:
            file.write(json.dumps(report, indent=2) + '\n')
        print(report['status'])
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError) as error:
        cli.exit(1, f'Wallet gas network preflight unavailable. {error}\n')


if __name__ == '__main__':
    main()
