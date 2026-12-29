import {readFile} from 'node:fs/promises';
import {ProtocolReader} from './protocol-api.ts';
import {createMetadataLambda} from './metadata-lambda.ts';
import {createMetadataIamPool} from './metadata-iam.ts';
const ca=await readFile(new URL('../config/rds-ca.pem',import.meta.url));
const {pool}=createMetadataIamPool(process.env,ca);
const reader=new ProtocolReader(pool);
export const handler=createMetadataLambda(reader,()=>reader.ensureQualified());
