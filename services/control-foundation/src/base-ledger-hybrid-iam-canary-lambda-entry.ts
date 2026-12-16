import { readFile } from 'node:fs/promises';
import { createHybridIamCanaryRuntime } from './base-ledger-hybrid-iam-canary.ts';

const ca = await readFile(new URL('../config/rds-ca.pem', import.meta.url));
export const handler = createHybridIamCanaryRuntime(process.env, ca);
