-- Disposable local rehearsal. No signing, broadcast, or runtime grant.
BEGIN;
DO $$ BEGIN
 IF current_database() !~ '^orio_test_gas_[a-f0-9]{32}$' OR session_user <> 'postgres' THEN
   RAISE EXCEPTION 'Base company submission rehearsal database required';
 END IF;
END $$;
CREATE TABLE orio_gas.local_base_relayer_nonce_claims (
 relayer text NOT NULL CHECK (relayer ~ '^0x[a-f0-9]{40}$'),
 nonce bigint NOT NULL CHECK (nonce BETWEEN 0 AND 9007199254740991),
 transaction_id text NOT NULL REFERENCES orio_gas.reservations,
 purpose text NOT NULL CHECK (purpose IN ('RECOVERY','COMPANY_BUNDLE')),
 PRIMARY KEY (relayer,nonce)
);
INSERT INTO orio_gas.local_base_relayer_nonce_claims
 SELECT relay_address,relay_nonce,transaction_id,'RECOVERY' FROM orio_gas.local_recovery_preparations;
CREATE TABLE orio_gas.local_company_bundle_preparations (
 transaction_id text PRIMARY KEY REFERENCES orio_gas.reservations,
 operation_id text NOT NULL,
 relayer text NOT NULL,
 relayer_nonce bigint NOT NULL,
 draft_sha256 text NOT NULL CHECK (draft_sha256 ~ '^[a-f0-9]{64}$'),
 preparation_digest text NOT NULL CHECK (preparation_digest ~ '^[a-f0-9]{64}$'),
 binding jsonb NOT NULL,
 FOREIGN KEY (transaction_id,operation_id) REFERENCES orio_gas.execution_bindings(transaction_id,operation_id),
 FOREIGN KEY (relayer,relayer_nonce) REFERENCES orio_gas.local_base_relayer_nonce_claims(relayer,nonce)
);
CREATE TABLE orio_gas.local_company_bundle_submission_proofs (
 transaction_id text PRIMARY KEY REFERENCES orio_gas.local_company_bundle_submissions,
 archive_sha256 text NOT NULL CHECK (archive_sha256 ~ '^[a-f0-9]{64}$'),
 report_sha256 text NOT NULL CHECK (report_sha256 ~ '^[a-f0-9]{64}$'),
 binding_digest text NOT NULL CHECK (binding_digest ~ '^[a-f0-9]{64}$'),
 native_payload_sha256 text NOT NULL CHECK (native_payload_sha256 ~ '^[a-f0-9]{64}$')
);

CREATE FUNCTION orio_gas.claim_local_recovery_nonce() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO orio_gas.local_base_relayer_nonce_claims VALUES (NEW.relay_address,NEW.relay_nonce,NEW.transaction_id,'RECOVERY')
 ON CONFLICT DO NOTHING;
 IF NOT EXISTS (SELECT 1 FROM orio_gas.local_base_relayer_nonce_claims
   WHERE relayer=NEW.relay_address AND nonce=NEW.relay_nonce AND transaction_id=NEW.transaction_id AND purpose='RECOVERY') THEN
   RAISE EXCEPTION 'Relayer nonce conflicts with local_base_relayer_nonce_claims_pkey' USING ERRCODE='23505';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER claim_shared_nonce BEFORE INSERT ON orio_gas.local_recovery_preparations
 FOR EACH ROW EXECUTE FUNCTION orio_gas.claim_local_recovery_nonce();
REVOKE ALL ON FUNCTION orio_gas.claim_local_recovery_nonce() FROM PUBLIC;

REVOKE ALL ON orio_gas.local_company_bundle_preparations,orio_gas.local_company_bundle_submission_proofs,
 orio_gas.local_base_relayer_nonce_claims FROM PUBLIC;
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['local_company_bundle_preparations','local_company_bundle_submission_proofs','local_base_relayer_nonce_claims'] LOOP
   EXECUTE format('CREATE TRIGGER immutable_rows BEFORE UPDATE OR DELETE ON orio_gas.%I FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation()',t);
   EXECUTE format('CREATE TRIGGER immutable_table BEFORE TRUNCATE ON orio_gas.%I FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation()',t);
 END LOOP;
END $$;
COMMIT;
