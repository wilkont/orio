-- Disposable local rehearsal. The trusted fixture stages the exact submission.
BEGIN;
DO $$ BEGIN
 IF current_database() !~ '^orio_test_gas_[a-f0-9]{32}$' OR session_user <> 'postgres' THEN
   RAISE EXCEPTION 'Base company bundle rehearsal database required';
 END IF;
END $$;

CREATE TABLE orio_gas.local_company_bundle_submissions (
 transaction_id text PRIMARY KEY REFERENCES orio_gas.reservations,
 operation_id text NOT NULL,
 native_hash text NOT NULL UNIQUE CHECK (native_hash ~ '^0x[a-f0-9]{64}$'),
 relayer text NOT NULL CHECK (relayer ~ '^0x[a-f0-9]{40}$'),
 calldata_digest text NOT NULL CHECK (calldata_digest ~ '^[a-f0-9]{64}$'),
 FOREIGN KEY (transaction_id, operation_id)
   REFERENCES orio_gas.execution_bindings(transaction_id, operation_id)
);
CREATE TABLE orio_gas.local_company_bundle_receipts (
 transaction_id text PRIMARY KEY REFERENCES orio_gas.local_company_bundle_submissions,
 evidence_digest text NOT NULL CHECK (evidence_digest ~ '^[a-f0-9]{64}$'),
 treasury jsonb NOT NULL,
 internal_transfer_sequence bigint
);
REVOKE ALL ON orio_gas.local_company_bundle_submissions,orio_gas.local_company_bundle_receipts FROM PUBLIC;
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['local_company_bundle_submissions','local_company_bundle_receipts'] LOOP
   EXECUTE format('CREATE TRIGGER immutable_rows BEFORE UPDATE OR DELETE ON orio_gas.%I FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation()',t);
   EXECUTE format('CREATE TRIGGER immutable_table BEFORE TRUNCATE ON orio_gas.%I FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation()',t);
 END LOOP;
END $$;
COMMIT;
