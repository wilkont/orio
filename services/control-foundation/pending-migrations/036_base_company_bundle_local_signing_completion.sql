-- Disposable local signed-archive completion. No signature, signing grant, or raw payload is stored.
BEGIN;
DO $$ BEGIN
 IF current_database() !~ '^orio_test_gas_[a-f0-9]{32}$' OR session_user <> 'postgres' THEN
   RAISE EXCEPTION 'Base company signing completion rehearsal database required';
 END IF;
END $$;
ALTER TABLE orio_gas.local_company_bundle_signing_claims
 ADD CONSTRAINT local_company_signing_claim_identity UNIQUE (transaction_id,approval_digest);
CREATE TABLE orio_gas.local_company_bundle_signing_completions (
 transaction_id text PRIMARY KEY REFERENCES orio_gas.local_company_bundle_submissions,
 approval_digest text NOT NULL,
 completion_digest text NOT NULL UNIQUE CHECK (completion_digest ~ '^[a-f0-9]{64}$'),
 report_sha256 text NOT NULL UNIQUE CHECK (report_sha256 ~ '^[a-f0-9]{64}$'),
 completed_at timestamptz NOT NULL,
 FOREIGN KEY (transaction_id,approval_digest)
  REFERENCES orio_gas.local_company_bundle_signing_claims(transaction_id,approval_digest)
);
REVOKE ALL ON orio_gas.local_company_bundle_signing_completions FROM PUBLIC;
CREATE TRIGGER immutable_rows BEFORE UPDATE OR DELETE ON orio_gas.local_company_bundle_signing_completions
 FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER immutable_table BEFORE TRUNCATE ON orio_gas.local_company_bundle_signing_completions
 FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation();
COMMIT;
