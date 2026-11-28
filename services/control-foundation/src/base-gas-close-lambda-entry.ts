import { readFile } from 'node:fs/promises';
import { createBaseGasCloseRuntime } from './base-gas-close-runtime.ts';

const ca=await readFile(new URL('../config/rds-ca.pem',import.meta.url));
export const handler=createBaseGasCloseRuntime(process.env,ca);
