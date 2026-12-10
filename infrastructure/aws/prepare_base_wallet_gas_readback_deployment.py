"""Render a private diagnostic update for the existing paused wallet gas stack."""

import argparse
from hashlib import sha256
import json
from pathlib import Path
import re

from cfnlint.decode import decode
from prepare_base_wallet_gas_paused_deployment import ACCOUNT, COMPONENTS, TEMPLATE, bounded_file


def render_readback(template_path, config_path, subnet_a, subnet_b, security_group):
    if (subnet_a == subnet_b
            or not all(re.fullmatch(r'subnet-[a-f0-9]{17}', subnet) for subnet in (subnet_a, subnet_b))
            or not re.fullmatch(r'sg-[a-f0-9]{17}', security_group)):
        raise ValueError('Supply the two verified wallet subnet IDs and the wallet runtime security group')
    configuration = bounded_file(config_path, 8192)
    config = json.loads(configuration)
    if set(config) != {'databaseHost', 'archiveScope', 'canary'}:
        raise ValueError('Only the wallet gas diagnostic configuration can be deployed')
    template, errors = decode(str(template_path))
    if errors or not template:
        raise ValueError('Invalid paused wallet gas template')
    template['Description'] = 'Private ORIO wallet gas diagnostic update. Financial execution remains paused.'
    digest = sha256(configuration).hexdigest()
    for component, name in COMPONENTS.items():
        logical = component.capitalize()
        function = template['Resources'][logical]['Properties']
        function.update({
            'Role': f'arn:aws:iam::{ACCOUNT}:role/{name}-runtime',
            'ReservedConcurrentExecutions': 1,
            'VpcConfig': {'SubnetIds': [subnet_a, subnet_b], 'SecurityGroupIds': [security_group],
                          'Ipv6AllowedForDualStack': False},
            'Environment': {'Variables': {
                'ORIO_WALLET_GAS_MODE': 'READBACK', 'ORIO_WALLET_GAS_CONFIGURATION_SHA256': digest,
                'ORIO_WALLET_GAS_RPC_FIRST': 'https://base-rpc-primary.orio.io/',
                'ORIO_WALLET_GAS_RPC_SECOND': 'https://base-rpc-secondary.orio.io/',
            }},
        })
        template['Resources'][logical + 'Version']['Properties']['Description'] = f'Private wallet gas readback {digest}'
    return template


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('configuration', type=Path)
    cli.add_argument('subnet_a')
    cli.add_argument('subnet_b')
    cli.add_argument('security_group')
    cli.add_argument('new_template', type=Path)
    args = cli.parse_args()
    try:
        if args.new_template.suffix != '.json':
            raise ValueError('Supply a new JSON template path')
        template = render_readback(Path(__file__).with_name(TEMPLATE), args.configuration,
                                   args.subnet_a, args.subnet_b, args.security_group)
        content = (json.dumps(template, indent=2) + '\n').encode()
        with args.new_template.open('xb') as output:
            output.write(content)
        print(sha256(content).hexdigest())
    except (OSError, ValueError, KeyError, TypeError) as error:
        cli.exit(1, f'Private wallet gas diagnostic template unavailable. {error}\n')


if __name__ == '__main__':
    main()
