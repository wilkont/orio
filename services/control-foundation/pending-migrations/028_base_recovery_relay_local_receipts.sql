-- Local disposable recovery-relay acceptance only. No runtime role or network deployment.
BEGIN;
DO $$ BEGIN
 IF current_database() !~ '^orio_test_gas_[a-f0-9]{32}$' OR session_user <> 'postgres' THEN
   RAISE EXCEPTION 'Base recovery receipt rehearsal database required';
 END IF;
END $$;
CREATE TABLE orio_gas.local_recovery_receipts (
  execution_ref text PRIMARY KEY CHECK (execution_ref ~ '^eip155:8453:tx:0x[a-f0-9]{64}$'),
  transaction_id text NOT NULL UNIQUE REFERENCES orio_gas.reservations,
  report_digest text NOT NULL CHECK (report_digest ~ '^[a-f0-9]{64}$'),
  archive_digest text NOT NULL CHECK (archive_digest ~ '^[a-f0-9]{64}$')
);
REVOKE ALL ON orio_gas.local_recovery_receipts FROM PUBLIC;
CREATE TRIGGER immutable_rows BEFORE UPDATE OR DELETE ON orio_gas.local_recovery_receipts
 FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER immutable_table BEFORE TRUNCATE ON orio_gas.local_recovery_receipts
 FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation();
COMMIT;
