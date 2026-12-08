-- One irreversible attempt marker for the disposable company broadcaster rehearsal.
BEGIN;
DO $$ BEGIN
 IF current_database() !~ '^orio_test_gas_[a-f0-9]{32}$' OR session_user <> 'postgres' THEN
   RAISE EXCEPTION 'Base company broadcast claim rehearsal database required';
 END IF;
END $$;
CREATE TABLE orio_gas.local_company_bundle_broadcast_claims (
 transaction_id text PRIMARY KEY REFERENCES orio_gas.local_company_bundle_signing_completions,
 readiness_digest text NOT NULL CHECK (readiness_digest ~ '^[a-f0-9]{64}$'),
 approval_digest text NOT NULL UNIQUE CHECK (approval_digest ~ '^[a-f0-9]{64}$'),
 package_sha256 text NOT NULL CHECK (package_sha256 ~ '^[a-f0-9]{64}$'),
 claimed_at timestamptz NOT NULL,
 expires_at timestamptz NOT NULL CHECK (claimed_at < expires_at)
);
REVOKE ALL ON orio_gas.local_company_bundle_broadcast_claims FROM PUBLIC;
CREATE TRIGGER immutable_rows BEFORE UPDATE OR DELETE ON orio_gas.local_company_bundle_broadcast_claims
 FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER immutable_table BEFORE TRUNCATE ON orio_gas.local_company_bundle_broadcast_claims
 FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation();
COMMIT;
