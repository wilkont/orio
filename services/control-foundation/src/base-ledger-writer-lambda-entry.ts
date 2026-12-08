import { readFile } from 'node:fs/promises';
import { createBaseLedgerWriterRuntime } from './base-ledger-writer-runtime.ts';

const ca = await readFile(new URL('../config/rds-ca.pem', import.meta.url));
export const handler = createBaseLedgerWriterRuntime(process.env, ca);
