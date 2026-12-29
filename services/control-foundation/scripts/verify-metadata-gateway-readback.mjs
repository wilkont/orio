import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import template from '../../../infrastructure/aws/metadata-public-api.json' with { type: 'json' };

const account = '720232346199';
const region = 'us-east-1';
const resources = template.Resources;
const apiPlan = resources.MetadataApi.Properties;
const integrationPlan = resources.MetadataIntegration.Properties;
const stagePlan = resources.MetadataStage.Properties;
const routeKeys = Object.values(resources).filter(resource => resource.Type === 'AWS::ApiGatewayV2::Route')
  .map(resource => resource.Properties.RouteKey).sort();
const functionArn = integrationPlan.IntegrationUri;
const maxBytes = 64 * 1024;
const idPattern = /^[a-z0-9]{1,64}(?![\s\S])/;

if (functionArn !== `arn:aws:lambda:${region}:${account}:function:orio-spc-3-protocol-metadata`
  || routeKeys.length !== 4 || new Set(routeKeys).size !== 4
  || !routeKeys.every(key => /^GET \/[a-z0-9/-]+(?![\s\S])/.test(key))) {
  throw new Error('Update the verifier independently before changing the reviewed metadata API template.');
}

class VerificationError extends Error {}
function requireMatch(condition, message) {
  if (!condition) throw new VerificationError(message);
}

const emptyObject = value => value === undefined || (value != null && !Array.isArray(value)
  && typeof value === 'object' && Object.keys(value).length === 0);
const emptyArray = value => value === undefined || (Array.isArray(value) && value.length === 0);
const disallowed = value => value === undefined || value === false;
const one = value => value?.Items?.length === 1 && Array.isArray(value.Items) && !value.NextToken ? value.Items[0] : null;

function approvedStage(inventory) {
  const stage = one(inventory);
  const settings = stage?.DefaultRouteSettings;
  requireMatch(stage?.StageName === stagePlan.StageName && stage.AutoDeploy === true
    && typeof stage.DeploymentId === 'string' && idPattern.test(stage.DeploymentId)
    && typeof stage.LastUpdatedDate === 'string' && Number.isFinite(Date.parse(stage.LastUpdatedDate))
    && settings?.ThrottlingBurstLimit === stagePlan.DefaultRouteSettings.ThrottlingBurstLimit
    && settings?.ThrottlingRateLimit === stagePlan.DefaultRouteSettings.ThrottlingRateLimit
    && disallowed(settings?.DetailedMetricsEnabled) && disallowed(settings?.DataTraceEnabled)
    && (settings?.LoggingLevel === undefined || settings.LoggingLevel === 'OFF')
    && emptyObject(stage.RouteSettings) && emptyObject(stage.StageVariables) && emptyObject(stage.AccessLogSettings),
  'Gateway stage inventory or settings differ from the reviewed public metadata plan.');
  return { deploymentId: stage.DeploymentId, updatedAt: stage.LastUpdatedDate };
}

function verifyPolicy(response, apiId) {
  requireMatch(typeof response?.Policy === 'string' && typeof response.RevisionId === 'string'
    && /^[0-9a-z-]{1,128}(?![\s\S])/i.test(response.RevisionId), 'Expected the unqualified Lambda resource policy and revision.');
  const policy = JSON.parse(response.Policy);
  requireMatch(policy?.Version === '2012-10-17' && Array.isArray(policy.Statement)
    && policy.Statement.length === routeKeys.length, 'Lambda invocation policy has missing or extra statements.');
  const seen = new Set();
  for (const statement of policy.Statement) {
    const condition = statement?.Condition;
    // IAM treats condition-key names case-insensitively. AWS can serialize SourceArn in either case.
    const sourceArns = Object.entries(condition?.ArnLike ?? {});
    const sourceArn = sourceArns.filter(([key]) => key.toLowerCase() === 'aws:sourcearn');
    const sourceAccount = Object.entries(condition?.StringEquals ?? {}).map(([key, value]) => [key.toLowerCase(), value]);
    requireMatch(isDeepStrictEqual(Object.keys(statement ?? {}).sort(),
      ['Action', 'Condition', 'Effect', 'Principal', 'Resource', 'Sid'])
      && typeof statement.Sid === 'string' && statement.Sid.length > 0 && statement.Effect === 'Allow'
      && isDeepStrictEqual(statement.Principal, { Service: 'apigateway.amazonaws.com' })
      && statement.Action === 'lambda:InvokeFunction' && statement.Resource === functionArn
      && isDeepStrictEqual(Object.keys(condition ?? {}).sort(), ['ArnLike', 'StringEquals'])
      && sourceArns.length === 1 && sourceArn.length === 1
      && sourceAccount.length === 1 && sourceAccount[0][0] === 'aws:sourceaccount'
      && sourceAccount[0][1] === account,
    'Lambda invocation policy is not limited to the reviewed API Gateway source.');
    seen.add(sourceArn[0][1]);
  }
  const expected = routeKeys.map(key => `arn:aws:execute-api:${region}:${account}:${apiId}/*/GET${key.slice(4)}`).sort();
  requireMatch(isDeepStrictEqual([...seen].sort(), expected), 'Lambda invocation permissions differ from the four reviewed GET paths.');
}

export function verifyMetadataGatewayReadback(approvedApiId, bytes, approvedSha256) {
  requireMatch(typeof approvedApiId === 'string' && /^[a-z0-9]{10}(?![\s\S])/.test(approvedApiId),
    'Pass the independently approved API ID.');
  requireMatch(Buffer.isBuffer(bytes) && bytes.length <= maxBytes && typeof approvedSha256 === 'string'
    && createHash('sha256').update(bytes).digest('hex') === approvedSha256,
  'AWS capture differs from its independently recorded SHA-256.');
  const capture = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  requireMatch(isDeepStrictEqual(Object.keys(capture ?? {}).sort(),
    ['Api', 'CallerAccount', 'Deployment', 'Integrations', 'LambdaPolicy', 'Routes', 'StagesAfter', 'StagesBefore']),
  'Pass only the projected read-only gateway and Lambda policy capture.');
  const { Api: api, Deployment: deployment, Integrations: integrations, Routes: routes } = capture;
  const expectedEndpoint = `https://${approvedApiId}.execute-api.${region}.amazonaws.com`;
  const cors = api?.CorsConfiguration;
  requireMatch(capture.CallerAccount === account && api?.ApiId === approvedApiId && api.ApiEndpoint === expectedEndpoint
    && api.Name === apiPlan.Name && api.ProtocolType === apiPlan.ProtocolType && api.IpAddressType === apiPlan.IpAddressType
    && (api.RouteSelectionExpression === undefined || api.RouteSelectionExpression === '$request.method $request.path')
    && api.DisableExecuteApiEndpoint === false && Array.isArray(cors?.AllowOrigins)
    && isDeepStrictEqual([...cors.AllowOrigins].sort(), [...apiPlan.CorsConfiguration.AllowOrigins].sort())
    && isDeepStrictEqual(cors.AllowMethods, apiPlan.CorsConfiguration.AllowMethods)
    && disallowed(cors.AllowCredentials) && cors.MaxAge === apiPlan.CorsConfiguration.MaxAge
    && emptyArray(cors.AllowHeaders) && emptyArray(cors.ExposeHeaders),
  'Gateway endpoint, account or CORS settings differ from the reviewed public metadata plan.');

  const stage = approvedStage(capture.StagesBefore);
  requireMatch(isDeepStrictEqual(approvedStage(capture.StagesAfter), stage) && deployment?.DeploymentId === stage.deploymentId
    && deployment.DeploymentStatus === 'DEPLOYED' && deployment.AutoDeployed === true,
  'The default stage did not report the same deployed revision across the capture.');

  const integration = one(integrations);
  requireMatch(typeof integration?.IntegrationId === 'string' && idPattern.test(integration.IntegrationId)
    && integration.IntegrationType === integrationPlan.IntegrationType && integration.IntegrationMethod === integrationPlan.IntegrationMethod
    && integration.IntegrationUri === functionArn && integration.PayloadFormatVersion === integrationPlan.PayloadFormatVersion
    && integration.TimeoutInMillis === integrationPlan.TimeoutInMillis
    && (integration.ConnectionType === undefined || integration.ConnectionType === 'INTERNET')
    && integration.ConnectionId === undefined && integration.CredentialsArn === undefined
    && integration.IntegrationSubtype === undefined && integration.TlsConfig === undefined
    && emptyObject(integration.RequestParameters) && emptyObject(integration.RequestTemplates)
    && emptyObject(integration.ResponseParameters),
  'Gateway integration is not the reviewed direct invocation of the metadata function.');
  requireMatch(!routes?.NextToken && Array.isArray(routes?.Items) && routes.Items.length === routeKeys.length
    && isDeepStrictEqual(routes.Items.map(route => route?.RouteKey).sort(), routeKeys)
    && new Set(routes.Items.map(route => route.RouteId)).size === routeKeys.length
    && routes.Items.every(route => route.Target === 'integrations/' + integration.IntegrationId
      && typeof route.RouteId === 'string' && idPattern.test(route.RouteId)
      && route.AuthorizationType === 'NONE' && disallowed(route.ApiKeyRequired) && route.AuthorizerId === undefined
      && emptyArray(route.AuthorizationScopes) && emptyObject(route.RequestModels) && emptyObject(route.RequestParameters)),
  'Gateway route inventory does not match the four reviewed GET paths.');
  verifyPolicy(capture.LambdaPolicy, approvedApiId);

  return {
    schema: 'orio.metadata_gateway_readback.v1',
    apiEndpoint: expectedEndpoint,
    deploymentId: stage.deploymentId,
    captureSha256: approvedSha256,
    matchedPublicGetPaths: routeKeys.length,
    deploymentAuthorized: false,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [apiId, capturePath, sha256] = process.argv.slice(2);
    requireMatch(process.argv.length === 5, 'Pass the approved API ID, projected AWS capture and capture SHA-256.');
    const file = statSync(capturePath);
    requireMatch(file.isFile() && file.size <= maxBytes, 'Expected a bounded local JSON input.');
    console.log(JSON.stringify(verifyMetadataGatewayReadback(apiId, readFileSync(capturePath), sha256), null, 2));
  } catch (error) {
    console.error(error instanceof VerificationError ? error.message : 'Gateway observation refused.');
    process.exitCode = 1;
  }
}
