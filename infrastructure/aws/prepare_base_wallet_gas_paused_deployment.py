"""Prepare the exact paused wallet gas artifact and stack review without AWS access."""

import argparse
import base64
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
from zipfile import BadZipFile, ZipFile


ACCOUNT = '720232346199'
REGION = 'us-east-1'
BUCKET = 'orio-base-ledger-artifacts-720232346199-useast1'
TEMPLATE = 'base-wallet-gas-paused-services.yaml'
COMPONENTS = {'issuer': 'orio-base-wallet-gas-approval-prod', 'stager': 'orio-base-wallet-gas-stage-prod'}
MAXIMUM_ZIP_BYTES = 16 * 1024 * 1024
RDS_CA_SHA256 = 'b1711d12bae51838581281e23b6cb97b1074016873b4dafc80ed14002462dd77'


def bounded_file(path, limit):
    if path.is_symlink() or not path.is_file():
        raise ValueError('Expected a regular local artifact file')
    with path.open('rb') as file:
        data = file.read(limit + 1)
    if not 0 < len(data) <= limit:
        raise ValueError('Artifact file exceeds its review limit')
    return data


def package_review(component, path):
    data = bounded_file(path, MAXIMUM_ZIP_BYTES)
    receipt_path = path.with_name(path.name + '.json')
    receipt_bytes = bounded_file(receipt_path, 6144)
    receipt = json.loads(receipt_bytes)
    checksum = sha256(data)
    artifact_sha = checksum.hexdigest()
    code_sha = base64.b64encode(checksum.digest()).decode('ascii')
    if not isinstance(receipt, dict) or receipt != {
        'kind': 'ORIO_BASE_WALLET_GAS_LAMBDA_BUILD', 'mode': component, 'handler': 'index.handler',
        'runtime': 'nodejs24.x', 'bytes': len(data), 'sha256': artifact_sha, 'codeSha256Base64': code_sha,
        'lockSha256': receipt.get('lockSha256'), 'configurationSha256': None, 'financialExecutionEnabled': False,
    } or receipt.get('financialExecutionEnabled') is not False:
        raise ValueError('Wallet gas build receipt does not match the code-only package')
    with ZipFile(BytesIO(data)) as archive:
        members = archive.namelist()
        if len(members) != len(set(members)) or any(
            member.startswith('config/') and member != 'config/rds-ca.pem' for member in members
        ):
            raise ValueError('Wallet gas package contains invalid archive members or release configuration')

        def member(name, limit):
            if archive.getinfo(name).file_size > limit:
                raise ValueError('Packaged configuration file exceeds its review limit')
            return archive.read(name)

        entry = member('index.mjs', 4096)
        if f"createWalletGasLambda('{component}',process.env,".encode() not in entry:
            raise ValueError('Wallet gas package entry point has the wrong mode')
        if sha256(member('package-lock.json', 262_144)).hexdigest() != receipt['lockSha256']:
            raise ValueError('Wallet gas package dependency lock differs from the receipt')
        if sha256(member('config/rds-ca.pem', 1_048_576)).hexdigest() != RDS_CA_SHA256:
            raise ValueError('Wallet gas package does not contain the pinned RDS CA')
    object_key = f'base-wallet-gas-{component}/{artifact_sha}.zip'
    title = component.capitalize()
    return {
        'functionName': COMPONENTS[component],
        'localArtifact': path.name,
        'buildReceiptSha256': sha256(receipt_bytes).hexdigest(),
        'sizeBytes': len(data),
        'objectKey': object_key,
        'checksumSha256Base64': code_sha,
        's3ObjectVersion': None,
        'knownDeploymentParameters': {
            f'{title}ArtifactSha256': artifact_sha,
            f'{title}CodeSha256': code_sha,
            f'{title}ArtifactVersion': None,
        },
    }


def prepare(issuer, stager, template_directory):
    if issuer.resolve() == stager.resolve():
        raise ValueError('The issuer and stager require distinct artifacts')
    template = bounded_file(template_directory / TEMPLATE, 65_536)
    return {
        'status': 'PAUSED_WALLET_GAS_DEPLOYMENT_REVIEW',
        'awsAccount': ACCOUNT, 'awsRegion': REGION, 'targetBucket': BUCKET,
        'template': TEMPLATE, 'templateSha256': sha256(template).hexdigest(),
        'packages': {name: package_review(name, path) for name, path in (('issuer', issuer), ('stager', stager))},
        'expectedResources': {
            f'{name}{suffix}': kind
            for name in ('Issuer', 'Stager')
            for suffix, kind in (('', 'AWS::Lambda::Function'), ('Version', 'AWS::Lambda::Version'),
                                 ('Role', 'AWS::IAM::Role'), ('Logs', 'AWS::Logs::LogGroup'))
        },
        'reservedConcurrentExecutions': 0,
        'awsCalls': 0, 'financialExecutionEnabled': False,
    }


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('issuer', type=Path)
    cli.add_argument('stager', type=Path)
    cli.add_argument('new_report', type=Path)
    args = cli.parse_args()
    try:
        report = prepare(args.issuer, args.stager, Path(__file__).resolve().parent)
        content = (json.dumps(report, indent=2) + '\n').encode()
        with args.new_report.open('xb') as file:
            file.write(content)
        print(sha256(content).hexdigest())
    except (BadZipFile, OSError, TypeError, ValueError, KeyError) as error:
        cli.exit(1, f'Paused deployment review unavailable. {error}\n')


if __name__ == '__main__':
    main()
