-- Disposable local rehearsal only.
BEGIN;
CREATE SCHEMA orio_rotation;
REVOKE ALL ON SCHEMA orio_rotation FROM PUBLIC;
CREATE TABLE orio_rotation.prior_checkpoints (
    controller text PRIMARY KEY,
    snapshot_digest text NOT NULL CHECK(snapshot_digest ~ '^[0-9a-f]{64}$'),
    ledger_head_hash text NOT NULL CHECK(ledger_head_hash ~ '^[0-9a-f]{64}$')
);
CREATE TABLE orio_rotation.rehearsed_rotations (
    controller text PRIMARY KEY REFERENCES orio_rotation.prior_checkpoints,
    evidence_sha256 text NOT NULL CHECK(evidence_sha256 ~ '^[0-9a-f]{64}$'),
    journal_sequence bigint NOT NULL UNIQUE REFERENCES orio_ledger.journals(sequence),
    next_snapshot_digest text NOT NULL CHECK(next_snapshot_digest ~ '^[0-9a-f]{64}$'),
    receipt_digest text NOT NULL CHECK(receipt_digest ~ '^[0-9a-f]{64}$'),
    rotation_block text NOT NULL,
    rotation_block_hash text NOT NULL,
    rotation_log_index text NOT NULL,
    old_asset text NOT NULL,
    new_asset text NOT NULL,
    old_book text NOT NULL,
    new_book text NOT NULL,
    rotation_transaction text NOT NULL,
    activation_event_index text NOT NULL,
    rotation_event_digest text NOT NULL CHECK(rotation_event_digest ~ '^[0-9a-f]{64}$'),
    checkpoint_event_digest text NOT NULL CHECK(checkpoint_event_digest ~ '^[0-9a-f]{64}$'),
    prior_version text NOT NULL,
    next_version text NOT NULL,
    currency text NOT NULL
);
CREATE TABLE orio_rotation.rehearsed_payouts (
    external_ref text PRIMARY KEY REFERENCES orio_settlement.receipt_claims,
    controller text NOT NULL REFERENCES orio_rotation.rehearsed_rotations,
    evidence_sha256 text NOT NULL CHECK(evidence_sha256 ~ '^[0-9a-f]{64}$'),
    journal_sequence bigint NOT NULL UNIQUE REFERENCES orio_ledger.journals(sequence),
    event_digest text NOT NULL CHECK(event_digest ~ '^[0-9a-f]{64}$'),
    event_block text NOT NULL,
    event_block_hash text NOT NULL
);
CREATE TABLE orio_rotation.history_cursors (
    controller text PRIMARY KEY REFERENCES orio_rotation.prior_checkpoints,
    frontier jsonb NOT NULL
);
CREATE TABLE orio_rotation.history_windows (
    controller text NOT NULL REFERENCES orio_rotation.history_cursors,
    start_digest text NOT NULL,
    evidence_sha256 text NOT NULL CHECK(evidence_sha256 ~ '^[0-9a-f]{64}$'),
    endpoint jsonb NOT NULL,
    PRIMARY KEY(controller,start_digest)
);
CREATE TABLE orio_rotation.rehearsed_transfers (
    external_ref text PRIMARY KEY REFERENCES orio_settlement.receipt_claims,
    controller text NOT NULL REFERENCES orio_rotation.rehearsed_rotations,
    evidence_sha256 text NOT NULL CHECK(evidence_sha256 ~ '^[0-9a-f]{64}$'),
    event_digest text NOT NULL CHECK(event_digest ~ '^[0-9a-f]{64}$'),
    event_block text NOT NULL,
    event_block_hash text NOT NULL,
    neutral boolean NOT NULL,
    journal_sequence bigint UNIQUE REFERENCES orio_ledger.journals(sequence),
    CHECK(neutral = (journal_sequence IS NULL))
);
CREATE TRIGGER prior_snapshot_append_only BEFORE UPDATE OR DELETE ON orio_rotation.prior_checkpoints
FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER rotation_append_only BEFORE UPDATE OR DELETE ON orio_rotation.rehearsed_rotations
FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER prior_snapshot_no_truncate BEFORE TRUNCATE ON orio_rotation.prior_checkpoints
FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER rotation_no_truncate BEFORE TRUNCATE ON orio_rotation.rehearsed_rotations
FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER payout_append_only BEFORE UPDATE OR DELETE ON orio_rotation.rehearsed_payouts
FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER payout_no_truncate BEFORE TRUNCATE ON orio_rotation.rehearsed_payouts
FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER history_append_only BEFORE UPDATE OR DELETE ON orio_rotation.history_windows
FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER history_no_truncate BEFORE TRUNCATE ON orio_rotation.history_windows
FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER transfer_append_only BEFORE UPDATE OR DELETE ON orio_rotation.rehearsed_transfers
FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER transfer_no_truncate BEFORE TRUNCATE ON orio_rotation.rehearsed_transfers
FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation();
COMMIT;
