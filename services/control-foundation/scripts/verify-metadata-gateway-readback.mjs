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
const routeKeys = ['GET /health', 'GET /ready', 'GET /v1/protocol/master', 'GET /v1/protocol/policy'];
const templateRouteKeys = Object.values(resources).filter(resource => resource.Type === 'AWS::ApiGatewayV2::Route')
  .map(resource => resource.Properties.RouteKey).sort();
const functionArn = integrationPlan.IntegrationUri;
const maxBytes = 64 * 1024;
const idPattern = /^[a-z0-9]{1,64}(?![\s\S])/;
export const metadataGatewayCapturePlan = Object.freeze({
  account, region, functionArn, maxBytes, stageName: stagePlan.StageName,
});

if (functionArn !== `arn:aws:lambda:${region}:${account}:function:orio-spc-3-protocol-metadata`
  || !isDeepStrictEqual(templateRouteKeys, routeKeys)) {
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
const one = value => Array.isArray(value?.Items) && value.Items.length === 1 && value.NextToken === undefined ? value.Items[0] : null;
const onlyKeys = (object, keys) => object != null && typeof object === 'object' && !Array.isArray(object)
  && Object.keys(object).every(key => keys.includes(key));

function approvedCors(origins, methods, credentials, maxAge, headers, exposed) {
  return Array.isArray(origins) && origins.every(origin => typeof origin === 'string')
    && isDeepStrictEqual([...origins].sort(), [...apiPlan.CorsConfiguration.AllowOrigins].sort())
    && isDeepStrictEqual(methods, apiPlan.CorsConfiguration.AllowMethods)
    && disallowed(credentials) && maxAge === apiPlan.CorsConfiguration.MaxAge
    && emptyArray(headers) && emptyArray(exposed);
}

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

function verifyStageExport(exported, apiId, expectedEndpoint) {
  const document = exported?.Definition;
  const paths = routeKeys.map(key => key.slice(4));
  requireMatch(onlyKeys(exported, ['ApiId', 'StageName', 'Definition'])
    && exported.ApiId === apiId && exported.StageName === stagePlan.StageName
    && onlyKeys(document, ['openapi', 'info', 'servers', 'paths', 'components', 'security', 'tags',
      'x-amazon-apigateway-cors', 'x-amazon-apigateway-importexport-version'])
    && typeof document.openapi === 'string' && /^3\.0\.\d+(?![\s\S])/.test(document.openapi)
    && (document['x-amazon-apigateway-importexport-version'] === undefined
      || document['x-amazon-apigateway-importexport-version'] === '1.0')
    && emptyArray(document.security) && onlyKeys(document.paths, paths)
    && Object.keys(document.paths).length === paths.length,
  'The deployed stage export is absent or differs from the reviewed OpenAPI routes.');

  const server = Array.isArray(document.servers) && document.servers.length === 1 ? document.servers[0] : null;
  requireMatch(onlyKeys(server, ['url', 'description', 'variables'])
    && (([expectedEndpoint, expectedEndpoint + '/'].includes(server.url) && emptyObject(server.variables))
      || (server.url === expectedEndpoint + '/{basePath}' && onlyKeys(server.variables, ['basePath'])
        && onlyKeys(server.variables.basePath, ['default', 'description']) && server.variables.basePath.default === '')),
  'The deployed stage export identifies a different API endpoint.');

  const cors = document['x-amazon-apigateway-cors'];
  requireMatch(onlyKeys(cors, ['allowOrigins', 'allowMethods', 'allowCredentials', 'maxAge', 'allowHeaders', 'exposeHeaders'])
    && approvedCors(cors.allowOrigins, cors.allowMethods, cors.allowCredentials, cors.maxAge, cors.allowHeaders, cors.exposeHeaders),
  'The deployed stage export has different CORS settings.');

  const integrationsKey = 'x-amazon-apigateway-integrations';
  const components = document.components === undefined ? {} : document.components;
  requireMatch(onlyKeys(components, [integrationsKey, 'schemas']) && emptyObject(components.schemas),
    'The deployed stage export contains unexpected components.');
  const shared = components[integrationsKey];
  const sharedNames = Object.keys(shared ?? {});
  requireMatch(shared === undefined || (sharedNames.length === 1 && onlyKeys(shared, [sharedNames[0]])
    && /^[a-zA-Z0-9_.-]{1,64}(?![\s\S])/.test(sharedNames[0])),
  'The deployed stage export contains unexpected components.');

  const integrationUri = `arn:aws:apigateway:${region}:lambda:path/2015-03-31/functions/${functionArn}/invocations`;
  for (const path of paths) {
    const pathItem = document.paths[path];
    const operation = pathItem?.get;
    requireMatch(onlyKeys(pathItem, ['get'])
      && onlyKeys(operation, ['operationId', 'summary', 'description', 'responses', 'tags',
        'security', 'parameters', 'x-amazon-apigateway-integration'])
      && emptyArray(operation.security) && emptyArray(operation.parameters),
    'The deployed stage export contains an unexpected method or authorization setting.');
    const extension = operation['x-amazon-apigateway-integration'];
    if (shared !== undefined) {
      requireMatch(isDeepStrictEqual(extension, { $ref: `#/components/${integrationsKey}/${sharedNames[0]}` }),
        'The deployed stage export contains an unexpected integration reference.');
    }
    const integration = shared === undefined ? extension : shared[sharedNames[0]];
    requireMatch(onlyKeys(integration, ['type', 'httpMethod', 'uri', 'payloadFormatVersion', 'timeoutInMillis',
      'connectionType', 'passthroughBehavior'])
      && integration.type === integrationPlan.IntegrationType.toLowerCase()
      && integration.httpMethod === integrationPlan.IntegrationMethod
      && [functionArn, integrationUri].includes(integration.uri)
      && integration.payloadFormatVersion === integrationPlan.PayloadFormatVersion
      && integration.timeoutInMillis === integrationPlan.TimeoutInMillis
      && (integration.connectionType === undefined || integration.connectionType === 'INTERNET')
      && (integration.passthroughBehavior === undefined || integration.passthroughBehavior === 'when_no_match'),
    'The deployed stage export does not invoke the reviewed metadata function directly.');
  }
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

const packageObservationKeys = ['CodeSha256', 'FunctionArn', 'LastUpdateStatus', 'PackageType', 'RevisionId', 'State', 'Version'];
export const metadataPackageProjection = `{${packageObservationKeys.map(key => `${key}:${key}`).join(',')}}`;

export function validateMetadataPackagePin(approvedPackageSha256) {
  requireMatch(typeof approvedPackageSha256 === 'string' && /^[a-f0-9]{64}(?![\s\S])/.test(approvedPackageSha256),
    'Pass the independently approved metadata ZIP SHA-256.');
}

export function verifyMetadataPackageObservation(observation, approvedPackageSha256) {
  validateMetadataPackagePin(approvedPackageSha256);
  requireMatch(isDeepStrictEqual(Object.keys(observation ?? {}).sort(), packageObservationKeys)
    && observation.FunctionArn === functionArn && observation.Version === '$LATEST' && observation.PackageType === 'Zip'
    && observation.State === 'Active' && observation.LastUpdateStatus === 'Successful'
    && typeof observation.RevisionId === 'string' && /^[0-9a-z-]{1,128}(?![\s\S])/i.test(observation.RevisionId)
    && observation.CodeSha256 === Buffer.from(approvedPackageSha256, 'hex').toString('base64'),
  'Lambda did not report the exact active approved metadata package.');
}

export function verifyMetadataGatewayReadback(approvedApiId, bytes, approvedSha256, approvedPackageSha256) {
  requireMatch(typeof approvedApiId === 'string' && /^[a-z0-9]{10}(?![\s\S])/.test(approvedApiId),
    'Pass the independently approved API ID.');
  requireMatch(Buffer.isBuffer(bytes) && bytes.length <= maxBytes && typeof approvedSha256 === 'string'
    && createHash('sha256').update(bytes).digest('hex') === approvedSha256,
  'AWS capture differs from its independently recorded SHA-256.');
  const capture = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  const gatewayKeys = ['Api', 'CallerAccount', 'Deployment', 'Integrations', 'LambdaPolicy', 'Routes', 'StageExport', 'StagesAfter', 'StagesBefore'];
  const withPackage = approvedPackageSha256 !== undefined;
  const expectedKeys = withPackage ? [...gatewayKeys, 'LambdaPackageBefore', 'LambdaPackageAfter'].sort() : gatewayKeys;
  requireMatch(isDeepStrictEqual(Object.keys(capture ?? {}).sort(), expectedKeys),
    'Pass only the projected read-only gateway evidence and, when requested, both package observations.');
  if (withPackage) {
    verifyMetadataPackageObservation(capture.LambdaPackageBefore, approvedPackageSha256);
    verifyMetadataPackageObservation(capture.LambdaPackageAfter, approvedPackageSha256);
    requireMatch(isDeepStrictEqual(capture.LambdaPackageBefore, capture.LambdaPackageAfter),
      'The metadata Lambda revision changed during the gateway capture.');
  }
  const { Api: api, Deployment: deployment, Integrations: integrations, Routes: routes } = capture;
  const expectedEndpoint = `https://${approvedApiId}.execute-api.${region}.amazonaws.com`;
  const cors = api?.CorsConfiguration;
  requireMatch(capture.CallerAccount === account && api?.ApiId === approvedApiId && api.ApiEndpoint === expectedEndpoint
    && api.Name === apiPlan.Name && api.ProtocolType === apiPlan.ProtocolType && api.IpAddressType === apiPlan.IpAddressType
    && (api.RouteSelectionExpression === undefined || api.RouteSelectionExpression === '$request.method $request.path')
    && api.DisableExecuteApiEndpoint === false
    && approvedCors(cors?.AllowOrigins, cors?.AllowMethods, cors?.AllowCredentials, cors?.MaxAge,
      cors?.AllowHeaders, cors?.ExposeHeaders),
  'Gateway endpoint, account or CORS settings differ from the reviewed public metadata plan.');

  const stage = approvedStage(capture.StagesBefore);
  requireMatch(isDeepStrictEqual(approvedStage(capture.StagesAfter), stage) && deployment?.DeploymentId === stage.deploymentId
    && deployment.DeploymentStatus === 'DEPLOYED' && deployment.AutoDeployed === true,
  'The default stage did not report the same deployed revision across the capture.');
  verifyStageExport(capture.StageExport, approvedApiId, expectedEndpoint);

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
  requireMatch(routes?.NextToken === undefined && Array.isArray(routes?.Items) && routes.Items.length === routeKeys.length
    && isDeepStrictEqual(routes.Items.map(route => route?.RouteKey).sort(), routeKeys)
    && new Set(routes.Items.map(route => route.RouteId)).size === routeKeys.length
    && routes.Items.every(route => route.Target === 'integrations/' + integration.IntegrationId
      && typeof route.RouteId === 'string' && idPattern.test(route.RouteId)
      && route.AuthorizationType === 'NONE' && disallowed(route.ApiKeyRequired) && route.AuthorizerId === undefined
      && emptyArray(route.AuthorizationScopes) && emptyObject(route.RequestModels) && emptyObject(route.RequestParameters)),
  'Gateway route inventory does not match the four reviewed GET paths.');
  verifyPolicy(capture.LambdaPolicy, approvedApiId);

  return {
    schema: withPackage ? 'orio.metadata_gateway_readback.v3' : 'orio.metadata_gateway_readback.v2',
    apiEndpoint: expectedEndpoint,
    deploymentId: stage.deploymentId,
    captureSha256: approvedSha256,
    matchedPublicGetPaths: routeKeys.length,
    matchedDeployedGetPaths: routeKeys.length,
    ...(withPackage ? { packageSha256: approvedPackageSha256,
      functionRevision: capture.LambdaPackageBefore.RevisionId } : {}),
    deploymentAuthorized: false,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [apiId, capturePath, sha256, approvedPackageSha256] = process.argv.slice(2);
    requireMatch(process.argv.length === 5 || process.argv.length === 6,
      'Pass the approved API ID, projected AWS capture, capture SHA-256 and optional approved ZIP SHA-256.');
    const file = statSync(capturePath);
    requireMatch(file.isFile() && file.size <= maxBytes, 'Expected a bounded local JSON input.');
    console.log(JSON.stringify(verifyMetadataGatewayReadback(apiId, readFileSync(capturePath), sha256, approvedPackageSha256), null, 2));
  } catch (error) {
    console.error(error instanceof VerificationError ? error.message : 'Gateway observation refused.');
    process.exitCode = 1;
  }
}
