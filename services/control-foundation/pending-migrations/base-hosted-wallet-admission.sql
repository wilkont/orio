BEGIN;
SET LOCAL search_path=pg_catalog;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='30s';
DO $$ BEGIN
 IF current_database()<>'orio_base_ledger' OR session_user<>'orio_base_admin' OR current_user<>session_user
    OR pg_is_in_recovery()
    OR NOT EXISTS (SELECT FROM pg_database WHERE datname=current_database() AND datdba=current_user::regrole)
    OR NOT EXISTS (SELECT FROM pg_stat_ssl WHERE pid=pg_backend_pid() AND ssl)
    OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname='rds_iam' AND NOT rolcanlogin AND NOT rolsuper)
    OR NOT pg_try_advisory_xact_lock(1869771119,1903322476)
 THEN RAISE EXCEPTION 'Hosted wallet admission requires the private production owner over TLS'; END IF;
 IF NOT EXISTS (SELECT FROM orio_master.current_election WHERE singleton AND state='DEPOSIT_PAUSED')
    OR EXISTS (SELECT FROM pg_database d CROSS JOIN LATERAL aclexplode(coalesce(d.datacl,acldefault('d',d.datdba))) a
      WHERE d.datname=current_database() AND a.grantee=0 AND a.privilege_type='CONNECT')
 THEN RAISE EXCEPTION 'Hosted wallet admission installation requires a paused private ledger'; END IF;
END $$;

CREATE TABLE orio_gas.hosted_base_wallet_admissions (
 transaction_id text NOT NULL,
 operation_id text NOT NULL,
 command jsonb NOT NULL,
 PRIMARY KEY(transaction_id,operation_id),
 FOREIGN KEY(transaction_id,operation_id) REFERENCES orio_gas.execution_bindings(transaction_id,operation_id)
);
REVOKE ALL ON orio_gas.hosted_base_wallet_admissions FROM PUBLIC;
CREATE TRIGGER immutable_wallet_admission BEFORE UPDATE OR DELETE ON orio_gas.hosted_base_wallet_admissions
 FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER immutable_wallet_admission_truncate BEFORE TRUNCATE ON orio_gas.hosted_base_wallet_admissions
 FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation();

CREATE FUNCTION orio_gas.bind_hosted_base_wallet_admission(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET lock_timeout='2s' AS $$
DECLARE reservation orio_gas.reservations; existing jsonb; prior_ref text; prior_digest text;
 prepared text; execution text; tx text; op text; observed numeric; now_seconds numeric;
BEGIN
 IF session_user<>'orio_base_wallet_admission_worker' OR jsonb_typeof(p) IS DISTINCT FROM 'object'
    OR NOT (p ?& array['transactionId','operationId','sender','quoteDigest','authorizationDigest','callDigest','permitDigest',
     'reservationId','userOperationHash','signedEnvelopeDigest','reportSha256','admissionDigest','blockTimestamp','requiredPrefundWei',
     'contractSetDigest','firstProvider','secondProvider','archiveVersion']) THEN RAISE EXCEPTION 'Invalid hosted wallet admission'; END IF;
 IF (SELECT count(*) FROM jsonb_object_keys(p))<>18
    OR EXISTS(SELECT FROM jsonb_each(p) f WHERE jsonb_typeof(f.value)<>'string')
    OR EXISTS(SELECT FROM unnest(array[p->>'transactionId',p->>'operationId']) id WHERE id !~ '^[A-Za-z0-9:_./-]{1,180}$')
    OR p->>'sender' !~ '^0x[0-9a-f]{40}$'
    OR EXISTS(SELECT FROM unnest(array[p->>'quoteDigest',p->>'authorizationDigest',p->>'callDigest',p->>'signedEnvelopeDigest',
      p->>'reportSha256',p->>'admissionDigest',p->>'contractSetDigest']) d WHERE d !~ '^[a-f0-9]{64}$' OR d=repeat('0',64))
    OR EXISTS(SELECT FROM unnest(array[p->>'permitDigest',p->>'reservationId',p->>'userOperationHash']) h
      WHERE h !~ '^0x[0-9a-f]{64}$' OR h='0x'||repeat('0',64))
    OR p->>'blockTimestamp' !~ '^[1-9][0-9]{0,15}$' OR p->>'requiredPrefundWei' !~ '^[1-9][0-9]{0,77}$'
    OR p->>'archiveVersion' !~ '^[a-zA-Z0-9._~+/=-]+$' OR length(p->>'archiveVersion')>1024 OR p->>'archiveVersion'='null'
 THEN RAISE EXCEPTION 'Invalid exact hosted wallet scope'; END IF;
 IF NOT EXISTS(SELECT FROM orio_autonomous.base_import_bindings b
   JOIN orio_autonomous.base_install_commands c USING(deployment_id,contract_set_digest,activation_digest)
   JOIN orio_autonomous.base_install_receipts r USING(authorization_id)
   JOIN orio_autonomous.base_writer_evidence e USING(authorization_id)
   WHERE b.login_role='orio_base_ledger_worker' AND b.contract_set_digest=p->>'contractSetDigest'
     AND e.runtime_manifest_sha256=b.contract_set_digest AND r.receipt->>'status'='HOSTED_BASE_LEDGER_INSTALL_RECORDED'
     AND e.first_provider=p->>'firstProvider' AND e.second_provider=p->>'secondProvider')
 THEN RAISE EXCEPTION 'Wallet admission differs from the installed Base deployment'; END IF;
 tx:=p->>'transactionId'; op:=p->>'operationId';
 prepared:='eip155:8453:reservation:'||substring(p->>'reservationId' FROM 3);
 execution:='eip155:8453:userop:'||substring(p->>'userOperationHash' FROM 3);
 SELECT * INTO reservation FROM orio_gas.reservations WHERE transaction_id=tx FOR UPDATE;
 IF NOT FOUND OR reservation.quote->>'chainId' IS DISTINCT FROM '8453'
    OR reservation.quote->>'digest' IS DISTINCT FROM p->>'quoteDigest'
    OR reservation.authorization_digest IS DISTINCT FROM p->>'authorizationDigest'
    OR reservation.quote->>'ownerRef' IS DISTINCT FROM p->>'sender'
    OR jsonb_array_length(reservation.quote->'operations') IS DISTINCT FROM 1
    OR reservation.quote#>>'{operations,0,operationId}' IS DISTINCT FROM op
    OR reservation.quote#>>'{operations,0,callDigest}' IS DISTINCT FROM p->>'callDigest'
    OR NOT coalesce((p->>'requiredPrefundWei')::numeric<=(reservation.quote->>'maximumNetworkWei')::numeric,false)
 THEN RAISE EXCEPTION 'Wallet admission differs from the committed gas reservation'; END IF;
 IF NOT EXISTS(SELECT FROM orio_gas.submissions s JOIN orio_gas.signing_preparations prep USING(transaction_id,operation_id)
    WHERE s.transaction_id=tx AND s.operation_id=op AND s.execution_ref=prepared
      AND prep.prepared_ref=prepared AND prep.typed_digest=p->>'permitDigest')
 THEN RAISE EXCEPTION 'Wallet admission differs from the protected signing preparation'; END IF;
 SELECT b.execution_ref,b.signed_payload_digest,a.command INTO prior_ref,prior_digest,existing
   FROM orio_gas.execution_bindings b LEFT JOIN orio_gas.hosted_base_wallet_admissions a USING(transaction_id,operation_id)
   WHERE b.transaction_id=tx AND b.operation_id=op;
 IF FOUND THEN
  IF (prior_ref,prior_digest,existing) IS DISTINCT FROM (execution,p->>'signedEnvelopeDigest',p)
    THEN RAISE EXCEPTION 'Conflicting hosted wallet execution binding'; END IF;
 ELSE
  observed:=(p->>'blockTimestamp')::numeric;
  now_seconds:=floor(extract(epoch FROM clock_timestamp()));
  IF observed>now_seconds OR now_seconds-observed>15 OR
     coalesce((reservation.quote->>'expiresAt')::timestamptz<=clock_timestamp(),true)
     OR EXISTS(SELECT FROM orio_gas.closures WHERE transaction_id=tx)
  THEN RAISE EXCEPTION 'Wallet admission is stale or the reservation is closed'; END IF;
  INSERT INTO orio_gas.execution_bindings VALUES(tx,op,execution,p->>'signedEnvelopeDigest');
  INSERT INTO orio_gas.hosted_base_wallet_admissions VALUES(tx,op,p);
 END IF;
 RETURN jsonb_build_object('status','HOSTED_BASE_WALLET_BINDING_RECORDED','executionRef',execution,
  'admissionDigest',p->>'admissionDigest','reportSha256',p->>'reportSha256','archiveVersion',p->>'archiveVersion',
  'broadcastAuthorized',false,'financialExecutionEnabled',false);
END $$;
REVOKE ALL ON FUNCTION orio_gas.bind_hosted_base_wallet_admission(jsonb) FROM PUBLIC;
CREATE ROLE orio_base_wallet_admission_worker NOLOGIN IN ROLE rds_iam;
GRANT CONNECT ON DATABASE orio_base_ledger TO orio_base_wallet_admission_worker;
GRANT USAGE ON SCHEMA orio_gas TO orio_base_wallet_admission_worker;
GRANT EXECUTE ON FUNCTION orio_gas.bind_hosted_base_wallet_admission(jsonb) TO orio_base_wallet_admission_worker;
DO $$ BEGIN
 IF has_table_privilege('orio_base_wallet_admission_worker','orio_gas.hosted_base_wallet_admissions','SELECT,INSERT,UPDATE,DELETE')
    OR has_table_privilege('orio_base_wallet_admission_worker','orio_gas.execution_bindings','SELECT,INSERT,UPDATE,DELETE')
    OR has_schema_privilege('orio_base_wallet_admission_worker','orio_gas','CREATE')
 THEN RAISE EXCEPTION 'Hosted wallet role exceeds the admission scope'; END IF;
END $$;
COMMIT;
