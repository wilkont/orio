import type { PoolClient } from 'pg';
import { assertProtocolReaderIdentity } from './protocol-reader-identity.ts';

/** Both checks run on the same read-only snapshot as metadata access. */
export async function assertMetadataReaderAuthority(client: PoolClient): Promise<void> {
  await assertProtocolReaderIdentity(client);
  const result = await client.query<{ allowed: boolean }>(`
    WITH principals AS (
      SELECT oid FROM pg_roles
      WHERE rolname IN (current_user, session_user) OR pg_has_role(session_user, oid, 'MEMBER')
    ), application_schemas AS (
      SELECT oid FROM pg_namespace
      WHERE nspname NOT IN ('pg_catalog', 'information_schema')
        AND NOT starts_with(nspname, 'pg_toast')
        AND NOT starts_with(nspname, 'pg_temp_')
    )
    SELECT
      NOT EXISTS (
        SELECT 1 FROM principals p CROSS JOIN pg_class c
        JOIN application_schemas n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
          AND (
            pg_has_role(p.oid, c.relowner, 'MEMBER')
            OR CASE WHEN current_setting('server_version_num')::integer >= 170000
              AND c.relkind <> 'S'
              THEN has_table_privilege(p.oid, c.oid, 'MAINTAIN') ELSE false END
          )
      )
      AND NOT EXISTS (
        SELECT 1 FROM principals p CROSS JOIN pg_proc f
        JOIN application_schemas n ON n.oid = f.pronamespace
        WHERE pg_has_role(p.oid, f.proowner, 'MEMBER')
          OR (f.prokind IN ('a', 'w') AND has_schema_privilege(p.oid, n.oid, 'USAGE')
            AND has_function_privilege(p.oid, f.oid, 'EXECUTE'))
      ) AS allowed`);
  if (result.rows.length !== 1 || result.rows[0]?.allowed !== true) {
    throw new Error('Protocol reader privileges are not sufficiently restricted');
  }
}
