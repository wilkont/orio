-- Disposable local relayer funding observation. No signing authority.
BEGIN;
DO $$ BEGIN
 IF current_database() !~ '^orio_test_gas_[a-f0-9]{32}$' OR session_user <> 'postgres' THEN
   RAISE EXCEPTION 'Base company liquidity rehearsal database required';
 END IF;
END $$;
CREATE TABLE orio_gas.local_company_bundle_liquidity (
 transaction_id text NOT NULL REFERENCES orio_gas.local_company_bundle_preparations,
 evidence_digest text NOT NULL CHECK (evidence_digest ~ '^[a-f0-9]{64}$'),
 report_sha256 text NOT NULL CHECK (report_sha256 ~ '^[a-f0-9]{64}$'),
 observed_at timestamptz NOT NULL,
 expires_at timestamptz NOT NULL CHECK (expires_at > observed_at),
 PRIMARY KEY (transaction_id,evidence_digest)
);
REVOKE ALL ON orio_gas.local_company_bundle_liquidity FROM PUBLIC;
CREATE TRIGGER immutable_rows BEFORE UPDATE OR DELETE ON orio_gas.local_company_bundle_liquidity
 FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER immutable_table BEFORE TRUNCATE ON orio_gas.local_company_bundle_liquidity
 FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation();
COMMIT;
