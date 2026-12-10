import { readFile } from 'node:fs/promises';
import { createHostedWalletGasCloseRuntime } from './base-gas-close-runtime.ts';

const ca=await readFile(new URL('../config/rds-ca.pem',import.meta.url));
export const handler=createHostedWalletGasCloseRuntime(process.env,ca);
