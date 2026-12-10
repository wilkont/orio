import { readFile } from 'node:fs/promises';
import { createHostedGasCloseRuntime } from './base-gas-close-runtime.ts';

const ca=await readFile(new URL('../config/rds-ca.pem',import.meta.url));
export const handler=createHostedGasCloseRuntime(process.env,ca);
