import { readFile } from 'node:fs/promises';
import { createBaseLedgerInstallerRuntime } from './base-ledger-install-runtime.ts';

const ca = await readFile(new URL('../config/rds-ca.pem', import.meta.url));
export const handler = createBaseLedgerInstallerRuntime(process.env, ca);
