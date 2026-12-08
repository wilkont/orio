-- Disposable local rehearsal. An attempted signing claim is consumed once.
BEGIN;
DO $$ BEGIN
 IF current_database() !~ '^orio_test_gas_[a-f0-9]{32}$' OR session_user <> 'postgres' THEN
   RAISE EXCEPTION 'Base company signing rehearsal database required';
 END IF;
END $$;
CREATE TABLE orio_gas.local_company_bundle_signing_claims (
 transaction_id text PRIMARY KEY REFERENCES orio_gas.local_company_bundle_preparations,
 liquidity_evidence_digest text NOT NULL,
 signing_digest text NOT NULL UNIQUE CHECK (signing_digest ~ '^0x[a-f0-9]{64}$'),
 approval_digest text NOT NULL UNIQUE CHECK (approval_digest ~ '^[a-f0-9]{64}$'),
 key_arn text NOT NULL CHECK (key_arn ~ '^arn:aws:kms:us-east-1:720232346199:key/[a-f0-9-]{36}$'),
 package_sha256 text NOT NULL CHECK (package_sha256 ~ '^[a-f0-9]{64}$'),
 claimed_at timestamptz NOT NULL,
 expires_at timestamptz NOT NULL CHECK (expires_at > claimed_at),
 FOREIGN KEY (transaction_id,liquidity_evidence_digest)
  REFERENCES orio_gas.local_company_bundle_liquidity(transaction_id,evidence_digest)
);
REVOKE ALL ON orio_gas.local_company_bundle_signing_claims FROM PUBLIC;
CREATE TRIGGER immutable_rows BEFORE UPDATE OR DELETE ON orio_gas.local_company_bundle_signing_claims
 FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER immutable_table BEFORE TRUNCATE ON orio_gas.local_company_bundle_signing_claims
 FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation();
COMMIT;
