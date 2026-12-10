from pathlib import Path
import unittest
from unittest.mock import patch

import publish_base_wallet_gas_paused_artifacts as publisher


class PausedWalletGasPublicationTest(unittest.TestCase):
    def test_uploads_are_conditional_and_ambiguous_write_is_reconciled_without_retry(self):
        scope = {'packages': {
            name: {'objectKey': name + '/artifact.zip', 'sizeBytes': 10, 'checksumSha256Base64': name + '-sha'}
            for name in publisher.COMPONENTS
        }}
        writes = []
        reads = []
        mismatch = False

        def aws(service, action, *args):
            if (service, action) == ('sts', 'get-caller-identity'):
                return {'Account': publisher.ACCOUNT}
            self.assertEqual(service, 's3api')
            self.assertEqual(args[:4], ('--bucket', publisher.BUCKET, '--expected-bucket-owner', publisher.ACCOUNT))
            name = args[5].split('/')[0]
            if action == 'put-object':
                writes.append(name)
                self.assertEqual(args[-2:], ('--if-none-match', '*'))
                self.assertEqual(args[args.index('--checksum-sha256') + 1], name + '-sha')
                if name == 'stager':
                    raise ValueError('simulated missing acknowledgment')
                return {'VersionId': name + '-v1'}
            self.assertEqual(action, 'head-object')
            reads.append((name, '--version-id' in args))
            return {'VersionId': name + '-v1', 'ContentLength': 10, 'ServerSideEncryption': 'AES256',
                    'ChecksumSHA256': 'wrong' if mismatch and name == 'stager' else name + '-sha'}

        with patch.object(publisher, 'verify_private_bucket') as bucket:
            paths = {name: Path(name + '.zip') for name in publisher.COMPONENTS}
            self.assertEqual(publisher.publish(aws, scope, paths), {'issuer': 'issuer-v1', 'stager': 'stager-v1'})
            bucket.assert_called_once_with(aws)
            self.assertEqual(writes, ['issuer', 'stager'])
            self.assertEqual(reads, [('issuer', True), ('stager', False), ('stager', True)])
            mismatch = True
            with self.assertRaisesRegex(ValueError, "stager publication requires reconciliation.*issuer-v1"):
                publisher.publish(aws, scope, paths)
