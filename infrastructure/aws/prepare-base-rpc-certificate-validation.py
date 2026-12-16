"""Prepare a two-account, create-only Route 53 batch for the ORIO RPC ACM certificates."""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import re
import runpy
import subprocess


FOUNDATION = runpy.run_path(str(Path(__file__).with_name("verify-base-ledger-foundation.py")))
aws_read, require = FOUNDATION["aws_read"], FOUNDATION["require"]
ACCOUNT, REGION, UUID = FOUNDATION["ACCOUNT"], FOUNDATION["REGION"], FOUNDATION["UUID"]
DNS_ACCOUNT = "710096437887"
ZONE_ID = "Z10370061YQMEZGKU5P4Y"
NAME_SERVERS = {"ns-802.awsdns-36.net", "ns-506.awsdns-63.com",
                "ns-1203.awsdns-22.org", "ns-1958.awsdns-52.co.uk"}
SLOTS = ("primary", "secondary")
CERTIFICATE_ARN = rf"arn:aws:acm:{REGION}:{ACCOUNT}:certificate/{UUID}"


def validate_record(slot, row):
    hostname = f"base-rpc-{slot}.orio.io"
    require(row["domain"] == hostname and re.fullmatch(CERTIFICATE_ARN, row["certificateArn"])
            and re.fullmatch(rf"_[a-f0-9]{{32}}\.{re.escape(hostname)}\.", row["name"])
            and re.fullmatch(r"_[a-f0-9]{32}\.[a-z0-9]+\.acm-validations\.aws\.", row["value"]),
            f"Unexpected ACM validation identity for {hostname}")


def read_certificate_records(certificate_arns, aws=aws_read):
    require(aws("sts", "get-caller-identity")["Account"] == ACCOUNT, "Unexpected ACM account")
    require(len(certificate_arns) == len(set(certificate_arns)) == len(SLOTS)
            and all(re.fullmatch(CERTIFICATE_ARN, arn) for arn in certificate_arns),
            "Expected two distinct target-account certificate ARNs")
    records = []
    for slot, arn in zip(SLOTS, certificate_arns):
        hostname = f"base-rpc-{slot}.orio.io"
        cert = aws("acm", "describe-certificate", "--certificate-arn", arn)["Certificate"]
        require(cert["CertificateArn"] == arn and cert["DomainName"] == hostname
                and cert["SubjectAlternativeNames"] == [hostname] and cert["Type"] == "AMAZON_ISSUED"
                and cert["KeyAlgorithm"] in {"EC-prime256v1", "EC_prime256v1"}
                and cert["Options"].get("Export") == "DISABLED"
                and cert["Status"] in {"PENDING_VALIDATION", "ISSUED"},
                f"Expected a current non-exportable ACM request for {hostname}")
        validations = cert["DomainValidationOptions"]
        require(len(validations) == 1 and validations[0]["DomainName"] == hostname
                and validations[0]["ValidationMethod"] == "DNS"
                and validations[0]["ValidationStatus"] in {"PENDING_VALIDATION", "SUCCESS"},
                f"Unexpected validation state for {hostname}")
        record = validations[0]["ResourceRecord"]
        require(record["Type"] == "CNAME", "Unexpected validation record type")
        row = {"domain": hostname, "certificateArn": arn, "name": record["Name"], "value": record["Value"]}
        validate_record(slot, row)
        records.append(row)
    return {"awsAccount": ACCOUNT, "awsRegion": REGION, "records": records}


def plan_dns_validation(certificate_readback, expected_sha256, aws=aws_read):
    require(len(certificate_readback) <= 8192 and sha256(certificate_readback).hexdigest() == expected_sha256,
            "ACM readback digest differs from the reviewed file")
    readback = json.loads(certificate_readback)
    records = readback["records"]
    require(readback["awsAccount"] == ACCOUNT and readback["awsRegion"] == REGION and len(records) == len(SLOTS)
            and len({row["certificateArn"] for row in records}) == len(SLOTS),
            "Expected the two reviewed ORIO ACM certificate records")
    for slot, record in zip(SLOTS, records):
        validate_record(slot, record)

    require(aws("sts", "get-caller-identity")["Account"] == DNS_ACCOUNT, "Unexpected Route 53 account")
    details = aws("route53", "get-hosted-zone", "--id", ZONE_ID)
    zone = details["HostedZone"]
    name_servers = details["DelegationSet"]["NameServers"]
    require(zone["Id"] == f"/hostedzone/{ZONE_ID}" and zone["Name"] == "orio.io."
            and zone["Config"]["PrivateZone"] is False and len(name_servers) == len(NAME_SERVERS)
            and {server.rstrip(".").lower() for server in name_servers} == NAME_SERVERS,
            "Expected the exact public ORIO.IO hosted zone and delegation")
    inventory = aws("route53", "list-resource-record-sets", "--hosted-zone-id", ZONE_ID)
    require(not any(inventory.get(field) for field in ("NextToken", "IsTruncated", "NextRecordName")),
            "Incomplete Route 53 readback")
    changes = []
    for record in records:
        existing = [row for row in inventory["ResourceRecordSets"] if row["Name"].lower() == record["name"]]
        record_set = {"Name": record["name"], "Type": "CNAME", "TTL": 300,
                      "ResourceRecords": [{"Value": record["value"]}]}
        if existing:
            require(len(existing) == 1
                    and {key: value for key, value in existing[0].items() if key != "TTL"}
                    == {key: value for key, value in record_set.items() if key != "TTL"},
                    f"Conflicting Route 53 record at {record['name']}")
        else:
            changes.append({"Action": "CREATE", "ResourceRecordSet": record_set})
    return {"Comment": "ORIO Base RPC ACM DNS validation", "Changes": changes}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    acm = modes.add_parser("read-acm", help="Read the exact certificate pair in the ORIO platform account")
    acm.add_argument("primary_arn")
    acm.add_argument("secondary_arn")
    acm.add_argument("output", type=Path)
    dns = modes.add_parser("plan-dns", help="Prepare the batch in the public DNS account")
    dns.add_argument("readback", type=Path)
    dns.add_argument("reviewed_sha256")
    dns.add_argument("output", type=Path)
    args = parser.parse_args()
    try:
        if args.mode == "read-acm":
            result = read_certificate_records((args.primary_arn, args.secondary_arn))
        else:
            with args.readback.open("rb") as readback:
                result = plan_dns_validation(readback.read(8193), args.reviewed_sha256)
        content = (json.dumps(result, indent=2) + "\n").encode()
        with args.output.open("xb") as output:
            output.write(content)
        print(json.dumps({"output": str(args.output), "sha256": sha256(content).hexdigest()}))
    except ValueError as exc:
        parser.exit(1, f"RPC certificate validation plan stopped. {exc}\n")
    except (KeyError, TypeError, OSError, subprocess.SubprocessError):
        parser.exit(1, "RPC certificate validation plan stopped. AWS metadata was unavailable or incomplete.\n")


if __name__ == "__main__":
    main()
