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
    next_snapshot_digest text NOT NULL CHECK(next_snapshot_digest ~ '^[0-9a-f]{64}$')
);
CREATE TRIGGER prior_snapshot_append_only BEFORE UPDATE OR DELETE ON orio_rotation.prior_checkpoints
FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER rotation_append_only BEFORE UPDATE OR DELETE ON orio_rotation.rehearsed_rotations
FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER prior_snapshot_no_truncate BEFORE TRUNCATE ON orio_rotation.prior_checkpoints
FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER rotation_no_truncate BEFORE TRUNCATE ON orio_rotation.rehearsed_rotations
FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation();
COMMIT;
