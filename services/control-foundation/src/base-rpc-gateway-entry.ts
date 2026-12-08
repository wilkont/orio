import { baseRpcGatewayReader, createBaseRpcGateway } from './base-rpc-gateway.ts';

const reader = baseRpcGatewayReader(process.env);
const server = createBaseRpcGateway(reader);
server.listen(8080, '0.0.0.0');
process.on('SIGTERM', () => server.close());
