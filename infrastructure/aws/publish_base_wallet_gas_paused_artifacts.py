"""Upload only the two approved code-only wallet gas packages to private S3."""

import argparse
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess
from zipfile import BadZipFile

from prepare_base_wallet_gas_paused_deployment import (
    ACCOUNT, BUCKET, COMPONENTS, REGION, bounded_file, prepare,
)
from verify_base_wallet_gas_paused_deployment import (
    HEX, VERSION, read_aws, require, verify_object_metadata, verify_private_bucket,
)


def publish(aws, scope, paths):
    require(aws('sts', 'get-caller-identity').get('Account') == ACCOUNT, 'Unexpected AWS account')
    verify_private_bucket(aws)
    retained = {}
    for component, package in scope['packages'].items():
        address = ('--bucket', BUCKET, '--expected-bucket-owner', ACCOUNT, '--key', package['objectKey'])
        try:
            try:
                result = aws('s3api', 'put-object', *address, '--body', str(paths[component].resolve()),
                             '--storage-class', 'STANDARD', '--content-length', str(package['sizeBytes']),
                             '--server-side-encryption', 'AES256', '--checksum-algorithm', 'SHA256',
                             '--checksum-sha256', package['checksumSha256Base64'], '--if-none-match', '*')
            except (OSError, ValueError, subprocess.SubprocessError):
                # A timeout or precondition failure may leave the exact object available.
                result = aws('s3api', 'head-object', *address, '--checksum-mode', 'ENABLED')
            version = result.get('VersionId')
            require(isinstance(version, str) and re.fullmatch(VERSION, version), 'Invalid S3 object version')
            actual = aws('s3api', 'head-object', *address, '--version-id', version, '--checksum-mode', 'ENABLED')
            verify_object_metadata(component, package, version, actual)
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            raise ValueError(f'{component} publication requires reconciliation. Verified versions: {retained}') from error
        retained[component] = version
    return retained


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('review', type=Path)
    cli.add_argument('approved_review_sha256')
    cli.add_argument('issuer', type=Path)
    cli.add_argument('stager', type=Path)
    cli.add_argument('new_report', type=Path)
    cli.add_argument('--apply', action='store_true')
    args = cli.parse_args()
    try:
        require(args.new_report.suffix == '.json' and not args.new_report.exists(), 'Supply a new JSON report path')
        content = bounded_file(args.review, 65_536)
        require(re.fullmatch(HEX, args.approved_review_sha256) and sha256(content).hexdigest() == args.approved_review_sha256,
                'Approved package review SHA-256 differs')
        scope = prepare(args.issuer, args.stager, Path(__file__).parent)
        require(json.loads(content) == scope, 'Local packages or template differ from the approved review')
        versions = publish(read_aws, scope, {name: getattr(args, name) for name in COMPONENTS}) if args.apply else {}
        report = {
            'status': 'PAUSED_PACKAGE_VERSIONS_VERIFIED' if args.apply else 'PAUSED_PACKAGE_PUBLICATION_REVIEW_VERIFIED',
            'awsAccount': ACCOUNT, 'awsRegion': REGION, 'bucket': BUCKET, 'reviewSha256': args.approved_review_sha256,
            'versions': versions, 'financialExecutionEnabled': False,
        }
        with args.new_report.open('x', encoding='utf-8') as output:
            output.write(json.dumps(report, indent=2) + '\n')
        print(report['status'])
    except (BadZipFile, OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
        cli.exit(1, f'Paused wallet gas package publication unavailable. {error}\n')


if __name__ == '__main__':
    main()
