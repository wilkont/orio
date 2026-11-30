-- Disposable local rehearsal only. No hosted authorization or role grant.
BEGIN;
CREATE TABLE orio_gas.local_base_wallet_admissions (
    transaction_id text NOT NULL,
    operation_id text NOT NULL,
    execution_ref text NOT NULL,
    admission_digest text NOT NULL CHECK (admission_digest ~ '^[0-9a-f]{64}$'),
    report_sha256 text NOT NULL CHECK (report_sha256 ~ '^[0-9a-f]{64}$'),
    PRIMARY KEY (transaction_id, operation_id),
    FOREIGN KEY (transaction_id, operation_id) REFERENCES orio_gas.execution_bindings(transaction_id, operation_id)
);
REVOKE ALL ON orio_gas.local_base_wallet_admissions FROM PUBLIC;
CREATE TRIGGER local_base_wallet_admission_immutable
BEFORE UPDATE OR DELETE ON orio_gas.local_base_wallet_admissions
FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER local_base_wallet_admission_no_truncate
BEFORE TRUNCATE ON orio_gas.local_base_wallet_admissions
FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation();
COMMIT;
