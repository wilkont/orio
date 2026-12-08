-- Local rehearsal only. No signer, broadcaster or runtime role is enrolled.
BEGIN;
DO $$ BEGIN
 IF current_database() !~ '^orio_test_gas_[a-f0-9]{32}$' OR session_user <> 'postgres' THEN
   RAISE EXCEPTION 'Base wallet enrollment rehearsal database required';
 END IF;
END $$;
ALTER TABLE orio_gas.local_base_relayer_nonce_claims
 DROP CONSTRAINT local_base_relayer_nonce_claims_purpose_check,
 ADD CHECK (purpose IN ('RECOVERY','COMPANY_BUNDLE','WALLET_ENROLLMENT'));
CREATE TABLE orio_gas.local_wallet_enrollment_drafts (
 transaction_id text PRIMARY KEY REFERENCES orio_gas.reservations,
 relayer text NOT NULL,
 relay_nonce bigint NOT NULL,
 draft_sha256 text NOT NULL CHECK (draft_sha256 ~ '^[a-f0-9]{64}$'),
 draft_bytes bytea NOT NULL CHECK (octet_length(draft_bytes) BETWEEN 1 AND 16384
  AND encode(sha256(draft_bytes),'hex') = draft_sha256),
 preparation_digest text NOT NULL CHECK (preparation_digest ~ '^[a-f0-9]{64}$'),
 signing_digest text NOT NULL CHECK (signing_digest ~ '^0x[a-f0-9]{64}$'),
 observed_at timestamptz NOT NULL,
 expires_at timestamptz NOT NULL
);
CREATE TABLE orio_gas.local_wallet_enrollment_signing_claims (
 transaction_id text PRIMARY KEY REFERENCES orio_gas.local_wallet_enrollment_drafts,
 signing_digest text NOT NULL UNIQUE CHECK (signing_digest ~ '^0x[a-f0-9]{64}$'),
 approval_digest text NOT NULL UNIQUE CHECK (approval_digest ~ '^[a-f0-9]{64}$'),
 key_arn text NOT NULL,
 package_sha256 text NOT NULL CHECK (package_sha256 ~ '^[a-f0-9]{64}$'),
 claimed_at timestamptz NOT NULL,
 expires_at timestamptz NOT NULL CHECK (expires_at > claimed_at),
 UNIQUE (transaction_id,approval_digest)
);
CREATE TABLE orio_gas.local_wallet_enrollment_submissions (
 transaction_id text PRIMARY KEY,
 operation_id text NOT NULL CHECK (operation_id = 'create-base-wallet'),
 execution_ref text NOT NULL UNIQUE REFERENCES orio_gas.submissions(execution_ref),
 relayer text NOT NULL,
 relay_nonce bigint NOT NULL,
 approval_digest text NOT NULL CHECK (approval_digest ~ '^[a-f0-9]{64}$'),
 completed_at timestamptz NOT NULL,
 archive_sha256 text NOT NULL CHECK (archive_sha256 ~ '^[a-f0-9]{64}$'),
 archive_bytes bytea NOT NULL CHECK (octet_length(archive_bytes) BETWEEN 1 AND 32768
  AND encode(sha256(archive_bytes),'hex') = archive_sha256),
 report_sha256 text NOT NULL CHECK (report_sha256 ~ '^[a-f0-9]{64}$'),
 binding_digest text NOT NULL CHECK (binding_digest ~ '^[a-f0-9]{64}$'),
 FOREIGN KEY (transaction_id,approval_digest) REFERENCES orio_gas.local_wallet_enrollment_signing_claims(transaction_id,approval_digest),
 FOREIGN KEY (transaction_id,operation_id) REFERENCES orio_gas.submissions(transaction_id,operation_id),
 FOREIGN KEY (relayer,relay_nonce) REFERENCES orio_gas.local_base_relayer_nonce_claims(relayer,nonce)
);
CREATE TABLE orio_gas.local_wallet_enrollment_receipts (
 transaction_id text PRIMARY KEY REFERENCES orio_gas.local_wallet_enrollment_submissions,
 execution_ref text NOT NULL UNIQUE REFERENCES orio_gas.local_wallet_enrollment_submissions(execution_ref),
 archive_sha256 text NOT NULL CHECK (archive_sha256 ~ '^[a-f0-9]{64}$'),
 report_sha256 text NOT NULL CHECK (report_sha256 ~ '^[a-f0-9]{64}$')
);

-- A staged draft remains immutable even when its unsigned nonce lease is released.
CREATE FUNCTION orio_gas.require_local_wallet_enrollment_nonce() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM orio_gas.local_base_relayer_nonce_claims
   WHERE (relayer,nonce,transaction_id,purpose)=(NEW.relayer,NEW.relay_nonce,NEW.transaction_id,'WALLET_ENROLLMENT')) THEN
  RAISE EXCEPTION 'Wallet enrollment draft lacks its exact nonce claim';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER require_nonce BEFORE INSERT ON orio_gas.local_wallet_enrollment_drafts
 FOR EACH ROW EXECUTE FUNCTION orio_gas.require_local_wallet_enrollment_nonce();

CREATE FUNCTION orio_gas.guard_local_relayer_nonce_release() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' AND OLD.purpose='WALLET_ENROLLMENT' AND EXISTS (
  SELECT 1 FROM orio_gas.local_wallet_enrollment_drafts d JOIN orio_gas.closures c USING(transaction_id)
  WHERE (d.transaction_id,d.relayer,d.relay_nonce)=(OLD.transaction_id,OLD.relayer,OLD.nonce)
   AND d.expires_at<=clock_timestamp() AND c.kind='CANCELLED'
   AND c.result->>'reason'='EXPIRED_UNSIGNED_WALLET_ENROLLMENT'
   AND NOT EXISTS (SELECT 1 FROM orio_gas.local_wallet_enrollment_signing_claims s WHERE s.transaction_id=d.transaction_id)
   AND NOT EXISTS (SELECT 1 FROM orio_gas.submissions s WHERE s.transaction_id=d.transaction_id)) THEN
  RETURN OLD;
 END IF;
 RAISE EXCEPTION 'Relayer nonce claim is immutable without an expired unsigned enrollment refund';
END $$;
DROP TRIGGER immutable_rows ON orio_gas.local_base_relayer_nonce_claims;
CREATE TRIGGER immutable_rows BEFORE UPDATE OR DELETE ON orio_gas.local_base_relayer_nonce_claims
 FOR EACH ROW EXECUTE FUNCTION orio_gas.guard_local_relayer_nonce_release();
REVOKE ALL ON FUNCTION orio_gas.require_local_wallet_enrollment_nonce(),orio_gas.guard_local_relayer_nonce_release() FROM PUBLIC;

REVOKE ALL ON orio_gas.local_wallet_enrollment_drafts,orio_gas.local_wallet_enrollment_submissions,
 orio_gas.local_wallet_enrollment_signing_claims,orio_gas.local_wallet_enrollment_receipts FROM PUBLIC;
CREATE TRIGGER immutable_rows BEFORE UPDATE OR DELETE ON orio_gas.local_wallet_enrollment_drafts
 FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER immutable_table BEFORE TRUNCATE ON orio_gas.local_wallet_enrollment_drafts
 FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER immutable_rows BEFORE UPDATE OR DELETE ON orio_gas.local_wallet_enrollment_signing_claims
 FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER immutable_table BEFORE TRUNCATE ON orio_gas.local_wallet_enrollment_signing_claims
 FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER immutable_rows BEFORE UPDATE OR DELETE ON orio_gas.local_wallet_enrollment_submissions
 FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER immutable_table BEFORE TRUNCATE ON orio_gas.local_wallet_enrollment_submissions
 FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER immutable_rows BEFORE UPDATE OR DELETE ON orio_gas.local_wallet_enrollment_receipts
 FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER immutable_table BEFORE TRUNCATE ON orio_gas.local_wallet_enrollment_receipts
 FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation();
COMMIT;
