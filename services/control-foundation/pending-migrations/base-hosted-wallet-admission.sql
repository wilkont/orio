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
CREATE TABLE orio_gas.hosted_base_wallet_dispatch_claims (
 transaction_id text NOT NULL,
 operation_id text NOT NULL,
 signed_request_digest text NOT NULL CHECK(signed_request_digest ~ '^[a-f0-9]{64}$'),
 bundler_scope_digest text NOT NULL CHECK(bundler_scope_digest ~ '^[a-f0-9]{64}$'),
 claimed_at timestamptz NOT NULL,
 expires_at timestamptz NOT NULL CHECK(claimed_at<expires_at),
 PRIMARY KEY(transaction_id,operation_id),
 FOREIGN KEY(transaction_id,operation_id) REFERENCES orio_gas.hosted_base_wallet_admissions(transaction_id,operation_id)
);
REVOKE ALL ON orio_gas.hosted_base_wallet_dispatch_claims FROM PUBLIC;
CREATE TRIGGER immutable_wallet_dispatch_claim BEFORE UPDATE OR DELETE ON orio_gas.hosted_base_wallet_dispatch_claims
 FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER immutable_wallet_dispatch_claim_truncate BEFORE TRUNCATE ON orio_gas.hosted_base_wallet_dispatch_claims
 FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation();

CREATE FUNCTION orio_gas.claim_hosted_base_wallet_dispatch(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET lock_timeout='2s' AS $$
DECLARE tx text; op text; hold orio_gas.reservations; admitted jsonb; execution text; claimed timestamptz; deadline timestamptz;
BEGIN
 IF session_user<>'orio_base_wallet_dispatch_worker' OR jsonb_typeof(p) IS DISTINCT FROM 'object'
    OR NOT (p ?& array['transactionId','operationId','admissionDigest','reportSha256','archiveVersion','executionRef',
      'signedEnvelopeDigest','signedRequestDigest','bundlerScopeDigest','expiresAtMs'])
 THEN RAISE EXCEPTION 'Invalid hosted wallet dispatch claim'; END IF;
 IF (SELECT count(*) FROM jsonb_object_keys(p))<>10
    OR EXISTS(SELECT FROM jsonb_each(p) f WHERE jsonb_typeof(f.value)<>'string')
    OR EXISTS(SELECT FROM unnest(array[p->>'transactionId',p->>'operationId']) id WHERE id !~ '^[A-Za-z0-9:_./-]{1,180}$')
    OR EXISTS(SELECT FROM unnest(array[p->>'admissionDigest',p->>'reportSha256',p->>'signedEnvelopeDigest',
      p->>'signedRequestDigest',p->>'bundlerScopeDigest']) d WHERE d !~ '^[a-f0-9]{64}$' OR d=repeat('0',64))
    OR p->>'expiresAtMs' !~ '^[1-9][0-9]{0,15}$'
 THEN RAISE EXCEPTION 'Invalid exact hosted wallet dispatch scope'; END IF;
 tx:=p->>'transactionId'; op:=p->>'operationId';
 SELECT * INTO hold FROM orio_gas.reservations WHERE transaction_id=tx FOR UPDATE;
 IF NOT FOUND OR hold.quote->>'chainId' IS DISTINCT FROM '8453'
 THEN RAISE EXCEPTION 'Wallet dispatch lacks the Base gas reservation'; END IF;
 SELECT a.command,b.execution_ref INTO admitted,execution
  FROM orio_gas.hosted_base_wallet_admissions a JOIN orio_gas.execution_bindings b USING(transaction_id,operation_id)
  WHERE a.transaction_id=tx AND a.operation_id=op AND b.signed_payload_digest=p->>'signedEnvelopeDigest';
 IF NOT FOUND OR (admitted->>'admissionDigest',admitted->>'reportSha256',admitted->>'archiveVersion',execution)
    IS DISTINCT FROM (p->>'admissionDigest',p->>'reportSha256',p->>'archiveVersion',p->>'executionRef')
 THEN RAISE EXCEPTION 'Wallet dispatch differs from the retained operation admission'; END IF;
 IF EXISTS(SELECT FROM orio_gas.hosted_base_wallet_dispatch_claims WHERE transaction_id=tx AND operation_id=op)
 THEN RAISE EXCEPTION 'Wallet dispatch attempt already consumed; reconcile the exact operation'; END IF;
 claimed:=clock_timestamp();
 deadline:=to_timestamp((p->>'expiresAtMs')::numeric/1000);
 IF deadline<=claimed OR deadline>(hold.quote->>'expiresAt')::timestamptz
    OR (admitted->>'blockTimestamp')::numeric NOT BETWEEN floor(extract(epoch FROM claimed))-15 AND floor(extract(epoch FROM claimed))
    OR EXISTS(SELECT FROM orio_gas.closures WHERE transaction_id=tx)
 THEN RAISE EXCEPTION 'Wallet dispatch admission is stale, expired or closed'; END IF;
 INSERT INTO orio_gas.hosted_base_wallet_dispatch_claims VALUES(tx,op,p->>'signedRequestDigest',p->>'bundlerScopeDigest',claimed,deadline);
 RETURN jsonb_build_object('status','HOSTED_BASE_WALLET_DISPATCH_ATTEMPT_CONSUMED','executionRef',execution,
    'signedRequestDigest',p->>'signedRequestDigest','bundlerScopeDigest',p->>'bundlerScopeDigest',
    'expiresAtMs',p->>'expiresAtMs','submitted',false,'financialExecutionEnabled',false);
END $$;
REVOKE ALL ON FUNCTION orio_gas.claim_hosted_base_wallet_dispatch(jsonb) FROM PUBLIC;
-- Recovery can inspect one exact retained dispatch without acquiring a lock or spending another attempt.
CREATE FUNCTION orio_gas.read_hosted_base_wallet_dispatch(p jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE result jsonb;
BEGIN
 IF session_user NOT IN ('orio_base_wallet_dispatch_worker','orio_base_wallet_dispatch_reader')
    OR jsonb_typeof(p) IS DISTINCT FROM 'object'
    OR octet_length(p::text)>4096
    OR NOT (p ?& array['transactionId','operationId','admissionDigest','reportSha256','archiveVersion',
      'executionRef','signedEnvelopeDigest','contractSetDigest'])
 THEN RAISE EXCEPTION 'Invalid hosted wallet dispatch recovery scope'; END IF;
 IF (SELECT count(*) FROM jsonb_object_keys(p))<>8
    OR EXISTS(SELECT FROM jsonb_each(p) f WHERE jsonb_typeof(f.value)<>'string')
 THEN RAISE EXCEPTION 'Invalid hosted wallet dispatch recovery scope'; END IF;

 SELECT jsonb_build_object(
    'status',CASE WHEN d.signed_request_digest IS NULL THEN 'WALLET_DISPATCH_ATTEMPT_NOT_RECORDED'
                  ELSE 'WALLET_DISPATCH_ATTEMPT_RECORDED' END,
    'executionRef',b.execution_ref,'admissionDigest',a.command->>'admissionDigest',
    'signedRequestDigest',d.signed_request_digest,'bundlerScopeDigest',d.bundler_scope_digest,
    'claimedAtMs',floor(extract(epoch FROM d.claimed_at)*1000)::text,
    'expiresAtMs',floor(extract(epoch FROM d.expires_at)*1000)::text,
    'submissionObserved',false,'retryAuthorized',false)
 INTO result
 FROM orio_gas.hosted_base_wallet_admissions a JOIN orio_gas.execution_bindings b USING(transaction_id,operation_id)
 LEFT JOIN orio_gas.hosted_base_wallet_dispatch_claims d USING(transaction_id,operation_id)
 WHERE a.transaction_id=p->>'transactionId' AND a.operation_id=p->>'operationId'
   AND b.execution_ref=p->>'executionRef' AND b.signed_payload_digest=p->>'signedEnvelopeDigest'
   AND (a.command->>'admissionDigest',a.command->>'reportSha256',a.command->>'archiveVersion',a.command->>'contractSetDigest')
      =(p->>'admissionDigest',p->>'reportSha256',p->>'archiveVersion',p->>'contractSetDigest');
 IF NOT FOUND THEN RAISE EXCEPTION 'Wallet dispatch recovery differs from the retained operation admission'; END IF;
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION orio_gas.read_hosted_base_wallet_dispatch(jsonb) FROM PUBLIC;

CREATE FUNCTION orio_gas.read_hosted_base_wallet_settlement_quote(p jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE attempt jsonb; result jsonb;
BEGIN
 IF session_user<>'orio_base_wallet_dispatch_reader' THEN RAISE EXCEPTION 'Unexpected wallet settlement quote login'; END IF;
 attempt:=orio_gas.read_hosted_base_wallet_dispatch(p);
 IF attempt->>'status'<>'WALLET_DISPATCH_ATTEMPT_RECORDED' THEN
   RAISE EXCEPTION 'Wallet settlement quote requires a recorded dispatch';
 END IF;
 SELECT jsonb_build_object('quote',r.quote,'authorizationDigest',r.authorization_digest) INTO STRICT result
 FROM orio_gas.reservations r JOIN orio_gas.hosted_base_wallet_admissions a USING(transaction_id)
 WHERE a.transaction_id=p->>'transactionId' AND a.operation_id=p->>'operationId'
   AND r.quote->>'digest'=a.command->>'quoteDigest'
   AND r.authorization_digest=a.command->>'authorizationDigest';
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION orio_gas.read_hosted_base_wallet_settlement_quote(jsonb) FROM PUBLIC;

CREATE ROLE orio_base_wallet_dispatch_worker NOLOGIN IN ROLE rds_iam;
CREATE ROLE orio_base_wallet_dispatch_reader NOLOGIN IN ROLE rds_iam;
GRANT CONNECT ON DATABASE orio_base_ledger TO orio_base_wallet_dispatch_worker;
GRANT USAGE ON SCHEMA orio_gas TO orio_base_wallet_dispatch_worker;
GRANT CONNECT ON DATABASE orio_base_ledger TO orio_base_wallet_dispatch_reader;
GRANT USAGE ON SCHEMA orio_gas TO orio_base_wallet_dispatch_reader;
GRANT EXECUTE ON FUNCTION orio_gas.claim_hosted_base_wallet_dispatch(jsonb) TO orio_base_wallet_dispatch_worker;
GRANT EXECUTE ON FUNCTION orio_gas.read_hosted_base_wallet_dispatch(jsonb)
 TO orio_base_wallet_dispatch_worker,orio_base_wallet_dispatch_reader;
GRANT EXECUTE ON FUNCTION orio_gas.read_hosted_base_wallet_settlement_quote(jsonb) TO orio_base_wallet_dispatch_reader;
DO $$ BEGIN
 IF has_table_privilege('orio_base_wallet_admission_worker','orio_gas.hosted_base_wallet_admissions','SELECT,INSERT,UPDATE,DELETE')
    OR has_table_privilege('orio_base_wallet_admission_worker','orio_gas.execution_bindings','SELECT,INSERT,UPDATE,DELETE')
    OR has_schema_privilege('orio_base_wallet_admission_worker','orio_gas','CREATE')
    OR has_table_privilege('orio_base_wallet_dispatch_worker','orio_gas.hosted_base_wallet_dispatch_claims','SELECT,INSERT,UPDATE,DELETE')
    OR has_function_privilege('orio_base_wallet_admission_worker','orio_gas.claim_hosted_base_wallet_dispatch(jsonb)','EXECUTE')
    OR has_function_privilege('orio_base_wallet_admission_worker','orio_gas.read_hosted_base_wallet_dispatch(jsonb)','EXECUTE')
    OR has_function_privilege('orio_base_wallet_dispatch_worker','orio_gas.bind_hosted_base_wallet_admission(jsonb)','EXECUTE')
    OR has_function_privilege('orio_base_wallet_dispatch_worker','orio_gas.read_hosted_base_wallet_settlement_quote(jsonb)','EXECUTE')
    OR has_function_privilege('orio_base_wallet_dispatch_reader','orio_gas.claim_hosted_base_wallet_dispatch(jsonb)','EXECUTE')
    OR has_function_privilege('orio_base_wallet_dispatch_reader','orio_gas.bind_hosted_base_wallet_admission(jsonb)','EXECUTE')
    OR has_table_privilege('orio_base_wallet_dispatch_reader','orio_gas.hosted_base_wallet_dispatch_claims','SELECT,INSERT,UPDATE,DELETE')
 THEN RAISE EXCEPTION 'Hosted wallet role exceeds the admission scope'; END IF;
END $$;
COMMIT;
