> Current-state update: public read-only deployment completed November 17, 2026; concurrency is now one. Earlier private-phase pause or pending-approval descriptions below are historical. See [actual public report](PUBLIC_METADATA_DEPLOYMENT_REPORT_2026-11-17.md). Do not replay completed bootstrap steps.

# Next proposal: public protocol metadata only

Prepared locally; no public endpoint has been created or authorized by the private deployment approval. Target AWS account 720232346199, us-east-1. The existing private service exposes only fixed protocol metadata and cannot execute financial operations.

## Concrete change

Deploy the eleven-resource `metadata-public-api.json` template: an HTTP API, one integration, four GET routes, four route-specific Lambda invocation permissions and one stage. The public paths are `/health`, `/ready`, `/v1/protocol/policy` and `/v1/protocol/master`. Anyone can request this public metadata. CORS allows the two ORIO.IO website origins and no cookies; CORS is not access control.

Each invocation permission is restricted to API Gateway, this account, the newly created API ID, GET and one exact path. No wildcard wallet/settlement route, customer record access, new database grant, signing permission, secret access, new application role or function URL is included. Integration invokes the already qualified existing function with HTTP event format 2.0. Throttle at one request per second with a burst of two, retain function concurrency one and its one-connection database pool. Keep the existing seven-day Lambda logs and standard API metrics; do not log request bodies, headers, query strings or IP addresses.

December 7 follow-up. Serial checks passed all four deployed routes. Three paired readiness and master requests consistently returned one HTTP 200 and one HTTP 503. AWS showed a burst of two, one reserved Lambda execution and four Lambda throttles in the observed minute. The corrected private function template reserves two concurrent executions to serve the admitted burst, with one database connection per execution environment. The API rate, burst, routes and reader authority stay at their approved values. Verify the live stack change set affects only function concurrency, then exercise all four routes and repeat the two-request probe after deployment.

AWS applied the verified concurrency-only update on December 7. All four routes returned their expected responses, and three paired requests returned HTTP 200 on both routes. To repeat the check, run `node scripts/verify-public-metadata.mjs <reviewed-baseline-receipt.json> <independent-baseline-sha256> <new-receipt.json>` from `services/control-foundation`. It uses only the four existing public GET routes, follows the admitted request rate, and compares the exact response hashes including the two-request burst. Use the separately reviewed paused metadata baseline. A capacity error, changed response, active execution declaration, or mismatched baseline fails the check.

Before publication, verify the exact deployed package and three-table database authority, current backups, database health and financially paused state. Update only the existing function's reserved concurrency from zero to one through a non-replacement change preview. Do not replace code, role or network configuration. Deploy the gateway only after reviewing the exact eleven additions. Use the provider's HTTPS endpoint; no domain/DNS/mail or legacy website changes are part of this phase.

## Candidate package custody

Qualification logs the Lambda package SHA-256 and the locked dependency SHA-256. Rebuild the exact reviewed source privately with the qualification Node version using `node scripts/build-metadata-lambda.mjs <new-private-output.zip>` from `services/control-foundation`. The builder uses uncompressed entries and fixed ZIP metadata. It includes the committed lockfile and omits npm-generated install-state metadata. Verify byte equality before approving an archive built on a different host. Compare the rebuilt digest with the successful hosted qualification receipt before retaining the exact ZIP in the owner-only versioned artifact store or proposing a code update. Existing deployed package digests remain the records for their original revisions. Package equality does not authorize deployment.

After an authorized update, the scoped AWS observer captures the unqualified metadata function with `GetFunction`, projecting only `{Configuration:Configuration,Concurrency:Concurrency}` to omit the temporary code URL. Keep the capture private and independently record its SHA-256 and the live reader security group ID from the approved stack. From `services/control-foundation`, compare the capture to the independently approved ZIP:

```sh
node scripts/verify-metadata-lambda-readback.mjs build-receipt.json APPROVED_ZIP_SHA256 APPROVED_READER_SECURITY_GROUP captured-function.json CAPTURE_SHA256
```

The receipt verifies the captured code digest, package size, read-only configuration, private placement, and reserved concurrency. It does not publish code or verify the API integration, effective IAM and database grants, or public responses. Perform those checks separately against the same approved deployment. [AWS Lambda GetFunction](https://docs.aws.amazon.com/lambda/latest/api/API_GetFunction.html).

### Gateway and invocation readback

Use the approved regional read-only AWS profile. Obtain the reviewed API ID and immutable IAM
role ID independently of the capture. From `services/control-foundation`, write a new capture
in a private directory. On Windows, use an existing destination with a private ACL.

```sh
node scripts/collect-metadata-gateway-readback.mjs "$APPROVED_PROFILE" "$APPROVED_API_ID" "$APPROVED_ROLE_ID" "$PRIVATE_CAPTURE_PATH"
```

The collector verifies the pinned API and assumed-role identity, brackets the export with
complete stage reads, and checks the invocation policy and caller again before writing the
capture. Its digest is a collection receipt. The independent reviewer still needs to confirm
the role's effective permissions, capture provenance and digest.

For a manual readback, capture `CallerAccount` from STS, then collect the complete `get-stages`
response as `StagesBefore`. Collect `get-api` as `Api`, `get-deployment` for the
observed deployment ID as `Deployment`, `get-integrations` as `Integrations`,
`get-routes` as `Routes`, and the unqualified metadata function's `get-policy`
response as `LambdaPolicy`. Export the deployed default stage with the same
read-only AWS session and approved API ID. Include the API Gateway extensions.

```sh
aws apigatewayv2 export-api --region us-east-1 --api-id "$APPROVED_API_ID" \
  --stage-name '$default' --specification OAS30 --output-type JSON \
  --include-extensions stage-definition.json
```

Record the actual export arguments and full JSON as `StageExport` with
`ApiId`, `StageName` and the parsed `Definition` object. Finally, collect
`get-stages` again as `StagesAfter`. Preserve the complete inner AWS service
responses, including pagination markers and the Lambda policy revision.
Keep the JSON private and have an independent reviewer verify the capture
procedure and record its SHA-256. An export without a stage selector returns
the latest configuration and cannot serve as the deployed stage evidence.

```sh
node scripts/verify-metadata-gateway-readback.mjs APPROVED_API_ID captured-gateway.json CAPTURE_SHA256
```

The receipt checks the captured route and integration inventory, restricted
invocation policy, and the deployed export for the same four GET routes,
direct integration and CORS settings. The stage identity must stay stable
throughout the observation. The verifier relies on the capture operator for
provenance. The invocation permissions cover each reviewed GET path on any
stage of the approved API. Compare the live public response receipt separately.
Effective database grants and release authorization require their own evidence.
[Export a deployed HTTP API stage](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-export.html) · [API Gateway Lambda invocation policy](https://docs.aws.amazon.com/lambda/latest/dg/services-apigateway.html).

### Bind the Gateway capture to the approved Lambda package

Pass the independently reviewed metadata ZIP SHA-256 as the final argument to both commands. Use the scoped observer with `lambda:GetFunctionConfiguration` on the reviewed metadata function. The collector requests only the function identity, revision, code digest and state fields. It checks the exact active ZIP and revision before the first stage read and after the final stage read.

```sh
node scripts/collect-metadata-gateway-readback.mjs "$APPROVED_PROFILE" "$APPROVED_API_ID" "$APPROVED_ROLE_ID" "$PRIVATE_CAPTURE_PATH" "$APPROVED_ZIP_SHA256"
node scripts/verify-metadata-gateway-readback.mjs "$APPROVED_API_ID" "$PRIVATE_CAPTURE_PATH" "$CAPTURE_SHA256" "$APPROVED_ZIP_SHA256"
```

Independently pin the build receipt and both private capture digests. Pass the original evidence to the combined verifier so it can recheck the package, deployment, configuration and each digest. The command refuses a match when the captures report different Lambda revisions, including when both revisions report the approved ZIP.

```sh
node scripts/verify-metadata-release-binding.mjs "$APPROVED_API_ID" "$APPROVED_READER_GROUP" "$APPROVED_ZIP_SHA256" "$BUILD_RECEIPT" "$BUILD_RECEIPT_SHA256" "$PRIVATE_GATEWAY_CAPTURE" "$GATEWAY_CAPTURE_SHA256" "$PRIVATE_LAMBDA_CAPTURE" "$LAMBDA_CAPTURE_SHA256"
```

The receipt describes historical observations. The Gateway bracket covers the capture window. Because the integration invokes `$LATEST`, repeat the capture after a function or Gateway update and before using it for a release decision. Confirm effective IAM and database permissions, current public behavior and publication approval separately. Gateway-only captures continue to use the v2 procedure above. [Lambda configuration readback](https://docs.aws.amazon.com/lambda/latest/api/API_GetFunctionConfiguration.html)

The combined verifier reads bounded local files and makes no AWS calls. Supply digest pins recorded by the independent reviewer. It exits with an error when a pin, approved setting or revision differs. A successful receipt supplies correlation evidence for the release reviewer. Keep the original captures private. The paired fixture tests cover independently pinned revision drift and verify that the combined receipt omits private configuration values and ARNs.

### Verify public behavior between control-plane observations

Use the same approved observer role, build receipt and full Lambda capture, plus the independently pinned public GET baseline. This command verifies the API deployment and Lambda revision, probes the four fixed GET routes and admitted two-request burst, then verifies the AWS binding again. Readiness must identify the protocol metadata reader. Capture or response drift aborts the command before it writes a receipt.

```sh
node scripts/qualify-metadata-public-binding.mjs "$APPROVED_PROFILE" "$APPROVED_API_ID" "$APPROVED_ROLE_ID" \
  "$APPROVED_READER_GROUP" "$APPROVED_ZIP_SHA256" "$BUILD_RECEIPT" "$BUILD_RECEIPT_SHA256" \
  "$PRIVATE_LAMBDA_CAPTURE" "$LAMBDA_CAPTURE_SHA256" "$PUBLIC_BASELINE" "$PUBLIC_BASELINE_SHA256" \
  "$PRIVATE_PUBLIC_BINDING_RECEIPT"
```

The command uses the existing read-only AWS actions and public GETs. Use an approved observation window and keep the new receipt in a restricted directory outside the checkout. It preserves the original Gateway capture bytes in Base64 with their SHA-256 digests for independent review. Both captures and the public probe carry start and finish times. The pair confirms matching observations at those points in time. The receipt carries no direct database-grant evidence or per-response revision marker. The full Lambda configuration digest remains independently pinned. Keep financial execution and deployment authorization disabled.

### Read back effective database grants for the metadata reader

Run the observer from `services/control-foundation` on an approved private host with a network path to the metadata database. Use scoped operator credentials authorized for `rds-db:connect` as `orio_protocol_reader`. Place `config/rds-ca.pem` from the independently reviewed metadata package beside the source. The command checks its pinned digest before connecting.

```sh
node scripts/verify-metadata-reader-grants.ts --observe --binding-receipt-sha256 "$RELEASE_BINDING_RECEIPT_SHA256"
```

The command uses the same pinned database target, TLS verification, and per-connection RDS IAM token path as the metadata Lambda. In one rolled-back read-only transaction it verifies the database, active and session users, primary status, and TLS, then applies the same reader authority guard as the Lambda. Identity mismatches, missing or excess grants, and connection failures stop the observation.

Retain the bounded JSON receipt outside the checkout and record its digest for independent review. The optional `--binding-receipt-sha256` flag records a reference to the separately reviewed package and Gateway or public-binding receipt. Compare the two receipts independently. Verify deployed Lambda IAM, package, Gateway binding and public behavior separately, and repeat the database observation before relying on it for release. A successful receipt records the database session and its effective privileges at the time of the check. Financial execution requires its own approval.

## Acceptance and rollback

Verify real HTTPS GET responses for all four paths, generic failures, denied write/settlement paths, ORIO origin CORS and the absence of customer/signing routes. Require truthful paused master state and financial execution disabled. Record source, gateway ID, endpoint, deployment/permission checks and public response hashes. Keep database metrics healthy and verify no unexpected grants. This is public information infrastructure, not financial launch acceptance.

If qualification fails or traffic/cost is unacceptable, set function concurrency to zero and remove only the new gateway stage/API and four invocation permissions. Preserve the qualified private service, database, account history and retained artifact. A failed or ambiguous deployment requires inspection before retrying.

## Approval and costs

Request up to $5 additional verification cost and up to $5/month additional API/function usage. The previously approved $1/month storage/log allowance remains separate. Metered public traffic can incur charges, including rejected traffic; throttling and concurrency protect backend capacity but are not provider-enforced spending caps. Check usage and pause/remove public access when the allowance is approached. No paid third-party plan, mainnet, financial transaction, reserve movement or customer activation is included.

Publishing this new access requires a separate confirmation because the private approval expressly excluded public endpoints. All independent engineering work can continue without financial activation. External review remains advisory.

References: [HTTP API resource](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-apigatewayv2-api.html), [stage and throttle settings](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-apigatewayv2-stage.html), [Lambda integration](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-apigatewayv2-integration.html).
