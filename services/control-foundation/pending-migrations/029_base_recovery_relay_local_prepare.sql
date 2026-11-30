-- Local-only preparation fence. No signer, execution permissions or hosted role.
BEGIN;
DO $$ BEGIN
 IF current_database() !~ '^orio_test_gas_[a-f0-9]{32}$' OR session_user <> 'postgres' THEN
   RAISE EXCEPTION 'Base recovery preparation rehearsal database required';
 END IF;
END $$;
CREATE TABLE orio_gas.local_recovery_preparations (
 transaction_id text PRIMARY KEY REFERENCES orio_gas.reservations,
 relay_address text NOT NULL CHECK (relay_address ~ '^0x[a-f0-9]{40}$'),
 relay_nonce bigint NOT NULL CHECK (relay_nonce >= 0 AND relay_nonce <= 9007199254740991),
 draft_digest text NOT NULL CHECK (draft_digest ~ '^[a-f0-9]{64}$'),
 preparation_digest text NOT NULL CHECK (preparation_digest ~ '^[a-f0-9]{64}$'),
 unsigned_payload_digest text NOT NULL CHECK (unsigned_payload_digest ~ '^[a-f0-9]{64}$'),
 signing_digest text NOT NULL CHECK (signing_digest ~ '^0x[a-f0-9]{64}$'),
 expires_at timestamptz NOT NULL,
 UNIQUE (relay_address,relay_nonce)
);
REVOKE ALL ON orio_gas.local_recovery_preparations FROM PUBLIC;
CREATE TRIGGER immutable_rows BEFORE UPDATE OR DELETE ON orio_gas.local_recovery_preparations
 FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER immutable_table BEFORE TRUNCATE ON orio_gas.local_recovery_preparations
 FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TABLE orio_gas.local_recovery_submissions (
 transaction_id text PRIMARY KEY REFERENCES orio_gas.local_recovery_preparations,
 execution_ref text NOT NULL UNIQUE REFERENCES orio_gas.submissions(execution_ref)
  CHECK (execution_ref ~ '^eip155:8453:tx:0x[a-f0-9]{64}$'),
 submission_archive_digest text NOT NULL CHECK (submission_archive_digest ~ '^[a-f0-9]{64}$'),
 verified_report_digest text NOT NULL CHECK (verified_report_digest ~ '^[a-f0-9]{64}$'),
 binding_digest text NOT NULL CHECK (binding_digest ~ '^[a-f0-9]{64}$'),
 signed_payload_digest text NOT NULL CHECK (signed_payload_digest ~ '^[a-f0-9]{64}$')
);
REVOKE ALL ON orio_gas.local_recovery_submissions FROM PUBLIC;
CREATE TRIGGER immutable_rows BEFORE UPDATE OR DELETE ON orio_gas.local_recovery_submissions
 FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER immutable_table BEFORE TRUNCATE ON orio_gas.local_recovery_submissions
 FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation();
COMMIT;
