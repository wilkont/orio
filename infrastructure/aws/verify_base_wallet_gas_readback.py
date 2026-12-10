"""Read AWS diagnostic deployment evidence without invoking the workloads."""

import argparse
from base64 import b64encode
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import re
import subprocess
from zipfile import BadZipFile, ZipFile

from cfnlint.decode import decode
from prepare_base_wallet_gas_paused_deployment import bounded_file
from prepare_base_wallet_gas_readback_deployment import render_readback
from verify_base_wallet_gas_paused_deployment import (
    ACCOUNT, CFN_ARN, COMPONENTS, REGION, STACK_NAME, TEMPLATE, UUID, VERSION,
    parameter_map, read_aws, require, stack_state, verify_objects, verify_private_bucket, verify_template,
)


def archive_scope(configuration, packages):
    scope, parameters = {'packages': {}}, {}
    for component, (path, version) in packages.items():
        require(re.fullmatch(VERSION, version), 'Invalid package S3 version')
        artifact = bounded_file(path, 25_000_000)
        digest = sha256(artifact)
        code_sha = b64encode(digest.digest()).decode('ascii')
        with ZipFile(BytesIO(artifact)) as archive:
            release = archive.getinfo('config/release.json')
            require(release.file_size == len(configuration) and archive.read(release) == configuration,
                    'Packaged diagnostic configuration differs')
            entry = archive.getinfo('index.mjs')
            require(entry.file_size <= 4096 and f"createWalletGasLambda('{component}',process.env,".encode()
                    in archive.read(entry), 'Wallet gas package mode differs')
        title = component.capitalize()
        parameters.update({f'{title}ArtifactSha256': digest.hexdigest(), f'{title}CodeSha256': code_sha,
                           f'{title}ArtifactVersion': version})
        scope['packages'][component] = {
            'objectKey': f'base-wallet-gas-{component}/{digest.hexdigest()}.zip',
            'sizeBytes': len(artifact), 'checksumSha256Base64': code_sha,
        }
    return scope, parameters


def resolve_policy(value, parameters, conditions=None):
    if conditions is None:
        conditions = {'ReadScope': True, 'SettlementScope': False}
    if isinstance(value, list):
        items = [resolve_policy(item, parameters, conditions) for item in value]
        return [item for item in items if item is not None]
    if not isinstance(value, dict):
        return value
    if 'Fn::If' in value:
        condition, yes, no = value['Fn::If']
        return resolve_policy(yes if conditions[condition] else no, parameters, conditions)
    if 'Fn::Sub' in value:
        return re.sub(r'\$\{([^}]+)\}', lambda match: parameters[match[1]], value['Fn::Sub'])
    if 'Fn::GetAtt' in value:
        return parameters['.'.join(value['Fn::GetAtt'])]
    if 'Ref' in value:
        return None if value['Ref'] == 'AWS::NoValue' else parameters[value['Ref']]
    return {key: resolve_policy(item, parameters, conditions) for key, item in value.items()}


def verify_proof_archive(aws, templates, scope):
    archive_template, key_template = templates
    archive_resource = archive_template['Resources']['Archive']['Properties']
    bucket = archive_resource['BucketName']
    key_arn = scope['encryptionKeyArn']
    require(scope['bucket'] == bucket
            and re.fullmatch(rf'arn:aws:kms:{REGION}:{ACCOUNT}:key/{UUID}', key_arn),
            'Unexpected diagnostic proof archive or key')
    verify_private_bucket(aws, bucket)
    bucket_args = ('--bucket', bucket, '--expected-bucket-owner', ACCOUNT)
    encryption, = aws('s3api', 'get-bucket-encryption', *bucket_args)['ServerSideEncryptionConfiguration']['Rules']
    require(encryption.get('BucketKeyEnabled', False) is False
            and encryption['ApplyServerSideEncryptionByDefault'] == {'SSEAlgorithm': 'aws:kms', 'KMSMasterKeyID': key_arn},
            'Archive bucket encryption or object-level KMS context differs')
    bucket_policy = resolve_policy(archive_template['Resources']['ArchivePolicy']['Properties']['PolicyDocument'],
                                   {'Archive.Arn': f'arn:aws:s3:::{bucket}', 'ArchiveKeyArn': key_arn})
    actual_bucket_policy = json.loads(aws('s3api', 'get-bucket-policy', *bucket_args)['Policy'])
    require(actual_bucket_policy == bucket_policy, 'Proof archive bucket policy differs')
    alias = key_template['Resources']['ArchiveAlias']['Properties']['AliasName']
    key = aws('kms', 'describe-key', '--key-id', alias)['KeyMetadata']
    require((key['Arn'], key['AWSAccountId'], key['KeySpec'], key['KeyUsage'], key['KeyManager'], key['Origin'],
             key['KeyState'], key['Enabled'], key['MultiRegion']) ==
            (key_arn, ACCOUNT, 'SYMMETRIC_DEFAULT', 'ENCRYPT_DECRYPT', 'CUSTOMER', 'AWS_KMS', 'Enabled', True, False),
            'Archive key metadata or alias differs')
    require(aws('kms', 'get-key-rotation-status', '--key-id', key_arn).get('KeyRotationEnabled') is True
            and aws('kms', 'list-grants', '--key-id', key_arn).get('Grants') == [],
            'Archive key rotation must be enabled and no grants may exist')
    key_policy = resolve_policy(key_template['Resources']['ArchiveKey']['Properties']['KeyPolicy'], {},
                                {'ArchiveAccess': True, 'SettlementAccess': False, 'ReadbackAccess': True})
    actual_key_policy = json.loads(aws('kms', 'get-key-policy', '--key-id', key_arn, '--policy-name', 'default')['Policy'])
    require(actual_key_policy == key_policy, 'Archive key policy differs from reviewed readback scope')
    return {'bucket': bucket, 'encryptionKeyArn': key_arn, 'keyAlias': alias}


def verify_roles(aws, template, role_stack, archive_key, network_group):
    stack, = aws('cloudformation', 'describe-stacks', '--stack-name', role_stack)['Stacks']
    require(stack['StackId'] == role_stack and stack['StackStatus'] in {'CREATE_COMPLETE', 'UPDATE_COMPLETE'},
            'Runtime role stack is not complete')
    parameters = parameter_map(stack)
    require(parameters.keys() == template['Parameters'].keys() and parameters['AccessPhase'] == 'readback'
            and parameters['ProofArchiveKeyArn'] == archive_key
            and parameters['ApprovalKeyArn'] != archive_key
            and parameters['ApprovalEndpointId'] != parameters['ProofEndpointId'], 'Runtime role stack is not read-only')
    verify_template(aws, template, '--stack-name', role_stack)
    key = aws('kms', 'describe-key', '--key-id', parameters['ApprovalKeyArn'])['KeyMetadata']
    require((key['Arn'], key['Enabled'], key['KeyState'], key['KeySpec']) ==
            (parameters['ApprovalKeyArn'], False, 'Disabled', 'ECC_NIST_EDWARDS25519'), 'Approval key is not disabled')
    group, = aws('ec2', 'describe-security-groups', '--group-ids', network_group)['SecurityGroups']
    endpoint, = aws('ec2', 'describe-vpc-endpoints', '--vpc-endpoint-ids', parameters['ProofEndpointId'])['VpcEndpoints']
    require(group['GroupId'] == network_group and group['OwnerId'] == ACCOUNT and group['VpcId'] == endpoint['VpcId']
            and endpoint['State'] == 'available' and endpoint['VpcEndpointType'] == 'Gateway'
            and endpoint['ServiceName'] == f'com.amazonaws.{REGION}.s3', 'Proof endpoint is outside the diagnostic VPC')
    resources = template['Resources']
    shared = resources['WalletGasReadPolicy']['Properties']
    policy_arn = f'arn:aws:iam::{ACCOUNT}:policy/{shared["ManagedPolicyName"]}'
    version = aws('iam', 'get-policy', '--policy-arn', policy_arn)['Policy']['DefaultVersionId']
    document = aws('iam', 'get-policy-version', '--policy-arn', policy_arn, '--version-id', version)['PolicyVersion']['Document']
    require(document == resolve_policy(shared['PolicyDocument'], parameters), 'Shared diagnostic policy differs')
    for resource in ('ApprovalIssuerRole', 'StagerRole'):
        role = resources[resource]['Properties']
        name = role['RoleName']
        actual = aws('iam', 'get-role', '--role-name', name)['Role']
        [policy] = role['Policies']
        policy_name = policy['PolicyName']
        require(actual['Arn'] == f'arn:aws:iam::{ACCOUNT}:role/{name}'
                and actual['AssumeRolePolicyDocument'] == role['AssumeRolePolicyDocument']
                and not actual.get('PermissionsBoundary')
                and aws('iam', 'list-attached-role-policies', '--role-name', name).get('AttachedPolicies') ==
                [{'PolicyName': shared['ManagedPolicyName'], 'PolicyArn': policy_arn}]
                and aws('iam', 'list-role-policies', '--role-name', name).get('PolicyNames') == [policy_name]
                and aws('iam', 'get-role-policy', '--role-name', name, '--policy-name', policy_name)['PolicyDocument'] ==
                resolve_policy(policy['PolicyDocument'], parameters), 'Diagnostic role grants differ')


def verify_versions(aws, template, parameters, stack):
    actual = stack_state(aws, stack, 'UPDATE_COMPLETE')
    require(parameter_map(actual) == parameters, 'Published package parameters differ')
    verify_template(aws, template, '--stack-name', stack)
    outputs = {item['OutputKey']: item['OutputValue'] for item in actual['Outputs']}
    require(outputs.keys() == {'IssuerVersionArn', 'StagerVersionArn'}, 'Diagnostic stack outputs differ')
    for component, name in COMPONENTS.items():
        logical = component.capitalize()
        arn = outputs[logical + 'VersionArn']
        expected = template['Resources'][logical]['Properties']
        function_arn = f'arn:aws:lambda:{REGION}:{ACCOUNT}:function:{name}'
        require(re.fullmatch(re.escape(function_arn) + r':[1-9][0-9]{0,11}', arn), 'Unpinned diagnostic function output')
        version = arn.rsplit(':', 1)[1]
        for qualifier in ('$LATEST', version):
            config = aws('lambda', 'get-function-configuration', '--function-name', name, '--qualifier', qualifier)
            vpc = config['VpcConfig']
            require(config['FunctionArn'] in ({function_arn, function_arn + ':$LATEST'} if qualifier == '$LATEST' else {arn})
                    and config['Version'] == qualifier and config.get('State') == 'Active'
                    and config.get('LastUpdateStatus', 'Successful') == 'Successful'
                    and config['CodeSha256'] == parameters[f'{logical}CodeSha256']
                    and all(config.get(key) == expected[key] for key in ('Runtime', 'Handler', 'Role', 'Architectures',
                                                                       'Environment', 'Timeout', 'MemorySize'))
                    and set(vpc['SubnetIds']) == set(expected['VpcConfig']['SubnetIds'])
                    and vpc['SecurityGroupIds'] == expected['VpcConfig']['SecurityGroupIds']
                    and vpc.get('Ipv6AllowedForDualStack', False) is False and not config.get('Layers')
                    and not config.get('FileSystemConfigs'), 'Diagnostic Lambda configuration differs')
            require(aws('lambda', 'get-policy', '--function-name', config['FunctionArn'], absent=True) is None,
                    'Unexpected Lambda invocation policy')
        require(aws('lambda', 'get-function-concurrency', '--function-name', name).get('ReservedConcurrentExecutions') == 1,
                'Diagnostic concurrency differs')
        for operation, field in (('list-aliases', 'Aliases'), ('list-function-url-configs', 'FunctionUrlConfigs'),
                                 ('list-event-source-mappings', 'EventSourceMappings')):
            require(aws('lambda', operation, '--function-name', name).get(field) == [], 'Unexpected diagnostic route or trigger')
    return outputs


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('configuration', type=Path)
    cli.add_argument('subnet_a')
    cli.add_argument('subnet_b')
    cli.add_argument('security_group')
    cli.add_argument('new_report', type=Path)
    for component in COMPONENTS:
        cli.add_argument(f'--{component}-zip', type=Path, required=True)
        cli.add_argument(f'--{component}-version', required=True)
    cli.add_argument('--stack', required=True)
    cli.add_argument('--role-stack', required=True)
    args = cli.parse_args()
    try:
        require(re.fullmatch(re.escape(CFN_ARN + f'stack/{STACK_NAME}/') + UUID, args.stack)
                and re.fullmatch(re.escape(CFN_ARN) + r'stack/orio-base-wallet-gas-[a-z0-9-]+/' + UUID, args.role_stack)
                and args.role_stack != args.stack, 'Unexpected diagnostic stack identities')
        require(not args.new_report.exists() and args.new_report.suffix == '.json', 'Supply a new JSON report path')
        directory = Path(__file__).parent
        configuration = bounded_file(args.configuration, 8192)
        template = render_readback(directory / TEMPLATE, args.configuration, args.subnet_a, args.subnet_b, args.security_group)
        pinned_digest = template['Resources']['Issuer']['Properties']['Environment']['Variables']['ORIO_WALLET_GAS_CONFIGURATION_SHA256']
        require(pinned_digest == sha256(configuration).hexdigest(), 'Readback configuration changed during review')
        scope, parameters = archive_scope(configuration, {
            name: (getattr(args, f'{name}_zip'), getattr(args, f'{name}_version')) for name in COMPONENTS
        })
        role_template, errors = decode(str(directory / 'base-wallet-gas-runtime-roles.yaml'))
        require(not errors and role_template, 'Invalid reviewed wallet gas role template')
        require(read_aws('sts', 'get-caller-identity').get('Account') == ACCOUNT, 'Unexpected AWS account')
        verify_objects(read_aws, scope, {name: parameters[f'{name.capitalize()}ArtifactVersion'] for name in COMPONENTS})
        archive_scope_config = json.loads(configuration)['archiveScope']
        proof_templates = []
        for name in ('base-wallet-admission-artifacts.yaml', 'base-wallet-admission-archive-key.yaml'):
            reviewed, errors = decode(str(directory / name))
            require(not errors and reviewed, f'Invalid reviewed archive template {name}')
            proof_templates.append(reviewed)
        proof_archive = verify_proof_archive(read_aws, proof_templates, archive_scope_config)
        verify_roles(read_aws, role_template, args.role_stack, proof_archive['encryptionKeyArn'], args.security_group)
        outputs = verify_versions(read_aws, template, parameters, args.stack)
        report = {
            'status': 'PRIVATE_WALLET_GAS_READBACK_DEPLOYMENT_MATCHES',
            'awsAccount': ACCOUNT, 'awsRegion': REGION, 'stackArn': args.stack, 'roleStackArn': args.role_stack,
            'configurationSha256': pinned_digest, 'publishedVersions': outputs, 'verifiedDeploymentParameters': parameters,
            'proofArchive': proof_archive,
            'awsMutations': False, 'diagnosticsInvoked': False, 'financialExecutionEnabled': False,
        }
        with args.new_report.open('x', encoding='utf-8') as file:
            file.write(json.dumps(report, indent=2) + '\n')
        print(report['status'])
    except (BadZipFile, OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError) as error:
        cli.exit(1, f'Diagnostic deployment evidence unavailable. {error}\n')


if __name__ == '__main__':
    main()
