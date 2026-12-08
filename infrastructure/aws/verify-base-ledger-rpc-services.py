"""Read AWS metadata for a reviewed pair of Base ledger PrivateLink services."""
import argparse
from datetime import datetime, timezone
from hashlib import sha256
import json
from pathlib import Path
import re
import runpy
import subprocess


FOUNDATION = runpy.run_path(str(Path(__file__).with_name("verify-base-ledger-foundation.py")))
ACCOUNT, REGION = FOUNDATION["ACCOUNT"], FOUNDATION["REGION"]
require = FOUNDATION["require"]
SERVICE = re.compile(r"com\.amazonaws\.vpce\.us-east-1\.(vpce-svc-[a-f0-9]{17})")
DNS_LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
HOSTNAME = re.compile(rf"(?:{DNS_LABEL}\.)+{DNS_LABEL}")


def verify_rpc_services(stack_arn, reviewed_bytes, expected_sha, aws=FOUNDATION["aws_read"]):
    observed_sha = sha256(reviewed_bytes).hexdigest()
    require(0 < len(reviewed_bytes) <= 8192 and observed_sha == expected_sha,
            "RPC service manifest differs from the reviewed bytes")
    manifest = json.loads(reviewed_bytes)
    require(isinstance(manifest, dict) and manifest.keys() == {"schemaVersion", "services"}
            and type(manifest["schemaVersion"]) is int and manifest["schemaVersion"] == 1,
            "Expected a version-one RPC service manifest")
    services = manifest["services"]
    require(isinstance(services, list) and len(services) == 2, "Expected two ordered RPC services")
    for item in services:
        require(isinstance(item, dict) and item.keys() == {"serviceName", "awsOwner", "dnsName"}
                and all(isinstance(value, str) for value in item.values())
                and SERVICE.fullmatch(item["serviceName"]) and re.fullmatch(r"[0-9]{12}", item["awsOwner"])
                and len(item["dnsName"]) <= 127 and HOSTNAME.fullmatch(item["dnsName"])
                and re.search(r"[a-z]", item["dnsName"].rsplit(".", 1)[-1]),
                "Invalid reviewed service name, AWS owner or private DNS hostname")
    names = [item["serviceName"] for item in services]
    hosts = [item["dnsName"] for item in services]
    require(len(set(names)) == len(set(hosts)) == 2, "Duplicate RPC service or DNS hostname")

    foundation = FOUNDATION["verify_foundation"](stack_arn, aws)
    subnets = foundation["computeSubnets"]
    zone_ids = {subnet["availabilityZoneId"] for subnet in subnets}
    zones = {subnet["availabilityZone"] for subnet in subnets}
    response = aws("ec2", "describe-vpc-endpoint-services", "--service-names", *names)
    details = {entry["ServiceName"]: entry for entry in response["ServiceDetails"]}
    require(not response.get("NextToken") and len(response["ServiceDetails"]) == len(details) == 2
            and details.keys() == set(names) and sorted(response["ServiceNames"]) == sorted(names),
            "AWS did not return exactly the two reviewed endpoint services")
    observed = []
    for expected in services:
        name = expected["serviceName"]
        actual = details[name]
        available_ids = actual.get("AvailabilityZoneIds")
        available_here = (zone_ids.issubset(available_ids) if available_ids else
                          None not in zones and len(zones) == 2 and zones.issubset(actual.get("AvailabilityZones", [])))
        require(actual["ServiceId"] == SERVICE.fullmatch(name)[1] and actual["Owner"] == expected["awsOwner"]
                and actual["ServiceRegion"] == REGION and actual["ServiceType"] == [{"ServiceType": "Interface"}]
                and actual["PrivateDnsName"] == expected["dnsName"] and actual["PrivateDnsNameVerificationState"] == "verified"
                and "ipv4" in actual["SupportedIpAddressTypes"] and actual.get("ManagesVpcEndpoints") is not True
                and type(actual["AcceptanceRequired"]) is bool and available_here,
                "RPC service identity, verified DNS, IPv4 support or compute-zone coverage differs")
        observed.append({**expected, "acceptanceRequired": actual["AcceptanceRequired"]})

    return {"status": "BASE_LEDGER_RPC_SERVICE_METADATA_MATCHED", "observedAt": datetime.now(timezone.utc).isoformat(),
            "account": ACCOUNT, "region": REGION, "foundationStackArn": stack_arn, "vpcId": foundation["vpcId"],
            "databaseResourceId": foundation["databaseResourceId"], "databaseGroupId": foundation["databaseGroupId"],
            "computeSubnets": subnets, "rpcServiceManifestSha256": observed_sha, "services": observed,
            "writerProviderOrder": hosts, "endpointsCreated": False, "routingVerified": False,
            "upstreamIndependenceVerified": False, "financialExecutionEnabled": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("foundation_stack_arn")
    parser.add_argument("reviewed_service_manifest", type=Path)
    parser.add_argument("reviewed_service_sha256")
    args = parser.parse_args()
    try:
        with args.reviewed_service_manifest.open("rb") as file:
            data = file.read(8193)
        print(json.dumps(verify_rpc_services(args.foundation_stack_arn, data, args.reviewed_service_sha256)))
    except (KeyError, TypeError, ValueError, OSError, subprocess.SubprocessError):
        parser.exit(1, "RPC services were not verified. Check the reviewed manifest, exact AWS scope and provider metadata.\n")


if __name__ == "__main__":
    main()
