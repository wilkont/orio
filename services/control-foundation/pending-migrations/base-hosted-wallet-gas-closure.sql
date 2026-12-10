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
    OR NOT EXISTS (SELECT FROM orio_master.current_election WHERE singleton AND state='DEPOSIT_PAUSED')
    OR NOT pg_try_advisory_xact_lock(1869771119,1903322476)
 THEN RAISE EXCEPTION 'Hosted wallet gas closure requires the paused private ledger owner over TLS'; END IF;
END $$;

CREATE TABLE orio_gas.hosted_wallet_close_evidence(
 approval_digest text PRIMARY KEY REFERENCES orio_gas.base_close_commands(approval_digest),
 native_transaction_hash text NOT NULL UNIQUE CHECK(native_transaction_hash ~ '^0x[a-f0-9]{64}$'),
 command jsonb NOT NULL
);
REVOKE ALL ON orio_gas.hosted_wallet_close_evidence FROM PUBLIC;
CREATE TRIGGER immutable_wallet_close BEFORE UPDATE OR DELETE ON orio_gas.hosted_wallet_close_evidence
 FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER immutable_wallet_close_truncate BEFORE TRUNCATE ON orio_gas.hosted_wallet_close_evidence
 FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TABLE orio_gas.hosted_wallet_close_approvals(
 approval_digest text PRIMARY KEY CHECK(approval_digest ~ '^[a-f0-9]{64}$'),
 command_digest text NOT NULL REFERENCES orio_gas.hosted_wallet_close_evidence(approval_digest),
 expires_at timestamptz NOT NULL CHECK(isfinite(expires_at))
);
REVOKE ALL ON orio_gas.hosted_wallet_close_approvals FROM PUBLIC;
CREATE TRIGGER immutable_wallet_close_approval BEFORE UPDATE OR DELETE ON orio_gas.hosted_wallet_close_approvals
 FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER immutable_wallet_close_approvals_truncate BEFORE TRUNCATE ON orio_gas.hosted_wallet_close_approvals
 FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation();

-- A native receipt is exclusive to one route. A unique index arbitrates even
-- when two authorized stagers use different reservations or snapshots.
CREATE TABLE orio_gas.hosted_close_native_receipts(
 native_transaction_hash text PRIMARY KEY,
 approval_digest text NOT NULL UNIQUE REFERENCES orio_gas.base_close_commands(approval_digest)
);
REVOKE ALL ON orio_gas.hosted_close_native_receipts FROM PUBLIC;
CREATE TRIGGER immutable_native_receipt BEFORE UPDATE OR DELETE ON orio_gas.hosted_close_native_receipts
 FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER immutable_native_receipts_truncate BEFORE TRUNCATE ON orio_gas.hosted_close_native_receipts
 FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation();
LOCK TABLE orio_gas.hosted_company_close_evidence IN SHARE ROW EXCLUSIVE MODE;
INSERT INTO orio_gas.hosted_close_native_receipts
 SELECT native_transaction_hash,approval_digest FROM orio_gas.hosted_company_close_evidence;
CREATE FUNCTION orio_gas.claim_hosted_close_native_receipt() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 INSERT INTO orio_gas.hosted_close_native_receipts VALUES(NEW.native_transaction_hash,NEW.approval_digest);
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION orio_gas.claim_hosted_close_native_receipt() FROM PUBLIC;
CREATE TRIGGER unique_company_close_receipt BEFORE INSERT ON orio_gas.hosted_company_close_evidence
 FOR EACH ROW EXECUTE FUNCTION orio_gas.claim_hosted_close_native_receipt();
CREATE TRIGGER unique_wallet_close_receipt BEFORE INSERT ON orio_gas.hosted_wallet_close_evidence
 FOR EACH ROW EXECUTE FUNCTION orio_gas.claim_hosted_close_native_receipt();

-- The stager verifies the signed approval, private proof archive and both Base
-- observations. SQL binds that evidence to the installed deployment and hold.
CREATE FUNCTION orio_gas.stage_hosted_wallet_close(p jsonb) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET lock_timeout='2s' AS $$
DECLARE
 tx text; op text; q jsonb; cost jsonb; deadline timestamptz; observed_ms numeric;
 execution numeric; payment numeric;
 command_digest text; command jsonb; prior_command jsonb; prior_approval orio_gas.hosted_wallet_close_approvals;
BEGIN
 IF session_user<>'orio_base_wallet_gas_stager' OR jsonb_typeof(p) IS DISTINCT FROM 'object'
    OR octet_length(p::text)>8192 OR NOT (p ?& array['transactionId','quoteDigest','signedEnvelopeDigest',
     'admissionDigest','reportSha256','archiveVersion','signedRequestDigest','bundlerScopeDigest',
     'contractSetDigest','firstProvider','secondProvider','nativeTransactionHash','observedBlockTimestamp',
     'eventRef','finalizedBlockHash','releaseApprovalSetDigest','policyDigest','approvalDigest','expiresAtMs','cost'])
 THEN RAISE EXCEPTION 'Invalid hosted wallet gas command'; END IF;
 cost:=p->'cost';
 IF (SELECT count(*) FROM jsonb_object_keys(p))<>20
    OR EXISTS(SELECT FROM jsonb_each(p) f WHERE f.key<>'cost' AND jsonb_typeof(f.value)<>'string')
    OR EXISTS(SELECT FROM unnest(array[p->>'quoteDigest',p->>'signedEnvelopeDigest',p->>'admissionDigest',
     p->>'reportSha256',p->>'signedRequestDigest',p->>'bundlerScopeDigest',p->>'contractSetDigest',
     p->>'policyDigest',p->>'approvalDigest']) d WHERE d !~ '^[a-f0-9]{64}$' OR d=repeat('0',64))
    OR p->>'transactionId' !~ '^[A-Za-z0-9:_./-]{1,180}$'
    OR p->>'nativeTransactionHash' !~ '^0x[a-f0-9]{64}$' OR p->>'nativeTransactionHash'='0x'||repeat('0',64)
    OR EXISTS(SELECT FROM unnest(array[p->>'finalizedBlockHash',p->>'releaseApprovalSetDigest']) h
       WHERE h !~ '^0x[a-f0-9]{64}$' OR h='0x'||repeat('0',64))
    OR p->>'eventRef' !~ ('^eip155:8453/tx:'||(p->>'nativeTransactionHash')||'/log:(0|[1-9][0-9]{0,77})$')
    OR p->>'observedBlockTimestamp' !~ '^[1-9][0-9]{0,12}$' OR p->>'expiresAtMs' !~ '^[1-9][0-9]{12}$'
    OR jsonb_typeof(cost) IS DISTINCT FROM 'object'
 THEN RAISE EXCEPTION 'Invalid hosted wallet gas command'; END IF;
 IF (SELECT count(*) FROM jsonb_object_keys(cost))<>7
    OR NOT (cost ?& array['operationId','executionRef','evidenceDigest','outcome','executionWei','l1DataWei','otherNetworkWei'])
    OR EXISTS(SELECT FROM jsonb_each(cost) f WHERE jsonb_typeof(f.value)<>'string')
    OR cost->>'operationId' !~ '^[A-Za-z0-9:_./-]{1,180}$'
    OR cost->>'executionRef' !~ '^eip155:8453:userop:[a-f0-9]{64}$'
    OR cost->>'evidenceDigest' !~ '^[a-f0-9]{64}$' OR cost->>'evidenceDigest'=repeat('0',64)
    OR cost->>'outcome'<>'SUCCESS' OR cost->>'executionWei' !~ '^[1-9][0-9]{0,77}$'
    OR cost->>'l1DataWei'<>'0' OR cost->>'otherNetworkWei'<>'0'
 THEN RAISE EXCEPTION 'Wallet gas closure requires successful EntryPoint-inclusive evidence'; END IF;

 tx:=p->>'transactionId'; op:=cost->>'operationId';
 observed_ms:=(p->>'observedBlockTimestamp')::numeric*1000;
 deadline:=to_timestamp((p->>'expiresAtMs')::numeric/1000);
 SELECT quote INTO q FROM orio_gas.reservations WHERE transaction_id=tx FOR UPDATE;
 IF NOT FOUND OR q->>'chainId' IS DISTINCT FROM '8453' OR q->>'paymentMethod' IS DISTINCT FROM 'PREPAID'
    OR q->>'digest' IS DISTINCT FROM p->>'quoteDigest'
    OR jsonb_array_length(q->'operations') IS DISTINCT FROM 1
    OR (q#>>'{operations,0,operationId}',q#>>'{operations,0,l1DataFeeCapWei}',q#>>'{operations,0,otherNetworkFeeCapWei}')
       IS DISTINCT FROM (op,'0'::text,'0'::text)
 THEN RAISE EXCEPTION 'Wallet gas closure differs from the committed inclusive quote'; END IF;
 IF NOT EXISTS(
   SELECT FROM orio_gas.hosted_base_wallet_admissions a
   JOIN orio_gas.hosted_base_wallet_dispatch_claims d USING(transaction_id,operation_id)
   JOIN orio_gas.execution_bindings b USING(transaction_id,operation_id)
   WHERE a.transaction_id=tx AND a.operation_id=op
     AND b.execution_ref=cost->>'executionRef' AND b.signed_payload_digest=p->>'signedEnvelopeDigest'
     AND (a.command->>'quoteDigest',a.command->>'admissionDigest',a.command->>'reportSha256',a.command->>'archiveVersion',
          a.command->>'contractSetDigest',a.command->>'firstProvider',a.command->>'secondProvider')
       = (p->>'quoteDigest',p->>'admissionDigest',p->>'reportSha256',p->>'archiveVersion',
          p->>'contractSetDigest',p->>'firstProvider',p->>'secondProvider')
     AND d.signed_request_digest=p->>'signedRequestDigest' AND d.bundler_scope_digest=p->>'bundlerScopeDigest'
     AND observed_ms>=floor(extract(epoch FROM d.claimed_at))*1000
     AND observed_ms<floor(extract(epoch FROM d.expires_at)*1000)
 ) THEN RAISE EXCEPTION 'Wallet gas closure differs from the retained dispatch'; END IF;
 IF NOT EXISTS(
   SELECT FROM orio_autonomous.base_import_bindings b
   JOIN orio_autonomous.base_install_commands c USING(deployment_id,contract_set_digest,activation_digest)
   JOIN orio_autonomous.base_install_receipts r USING(authorization_id)
   JOIN orio_autonomous.base_writer_evidence e USING(authorization_id)
   WHERE b.login_role='orio_base_ledger_worker' AND b.contract_set_digest=p->>'contractSetDigest'
     AND r.receipt->>'status'='HOSTED_BASE_LEDGER_INSTALL_RECORDED' AND e.runtime_manifest_sha256=b.contract_set_digest
     AND e.first_provider=p->>'firstProvider' AND e.second_provider=p->>'secondProvider'
 ) THEN RAISE EXCEPTION 'Wallet gas closure differs from the installed Base deployment'; END IF;

 command:=p-'approvalDigest'-'expiresAtMs';
 SELECT c.approval_digest,e.command INTO command_digest,prior_command
 FROM orio_gas.base_close_commands c LEFT JOIN orio_gas.hosted_wallet_close_evidence e USING(approval_digest)
 WHERE c.transaction_id=tx;
 IF FOUND THEN
   IF prior_command IS DISTINCT FROM command THEN RAISE EXCEPTION 'Conflicting hosted wallet gas command'; END IF;
   -- Reuse the immutable receipt claim. Renew only the deadline for the same evidence.
   SELECT * INTO prior_approval FROM orio_gas.hosted_wallet_close_approvals WHERE approval_digest=p->>'approvalDigest';
   IF FOUND THEN
     IF (prior_approval.command_digest,prior_approval.expires_at) IS DISTINCT FROM (command_digest,deadline)
     THEN RAISE EXCEPTION 'Conflicting hosted wallet gas approval'; END IF;
     RETURN prior_approval.approval_digest;
   END IF;
 END IF;
 IF deadline<=clock_timestamp() OR deadline>clock_timestamp()+interval '15 minutes'
 THEN RAISE EXCEPTION 'Invalid wallet gas closure deadline'; END IF;
 IF command_digest IS NULL THEN
   execution:=(cost->>'executionWei')::numeric;
   payment:=div(execution*(q#>>'{rate,unitsNumerator}')::numeric,(q#>>'{rate,weiDenominator}')::numeric);
   IF NOT coalesce(execution<=(q->>'maximumNetworkWei')::numeric
     AND execution<=(q#>>'{operations,0,executionGasLimit}')::numeric*(q#>>'{operations,0,maxFeePerGasWei}')::numeric
     AND payment BETWEEN 1 AND (q->>'maximumPaymentUnits')::numeric,false)
   THEN RAISE EXCEPTION 'Wallet gas fees exceed the committed authorization or require review'; END IF;
   command_digest:=p->>'approvalDigest';
   -- The wallet wrapper alone checks the finite, per-approval posting deadline.
   INSERT INTO orio_gas.base_close_commands VALUES('orio_base_wallet_gas_worker',tx,p->>'quoteDigest',
     p->>'signedEnvelopeDigest',p->>'policyDigest',cost,'infinity',command_digest);
   INSERT INTO orio_gas.hosted_wallet_close_evidence VALUES(command_digest,p->>'nativeTransactionHash',command);
 END IF;
 INSERT INTO orio_gas.hosted_wallet_close_approvals VALUES(p->>'approvalDigest',command_digest,deadline);
 RETURN p->>'approvalDigest';
END $$;
REVOKE ALL ON FUNCTION orio_gas.stage_hosted_wallet_close(jsonb) FROM PUBLIC;

CREATE FUNCTION orio_gas.apply_hosted_wallet_close(p_approval_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET lock_timeout='2s' AS $$
DECLARE approval orio_gas.hosted_wallet_close_approvals; tx text;
BEGIN
 IF session_user<>'orio_base_wallet_gas_worker' THEN RAISE EXCEPTION 'No matching hosted wallet gas command'; END IF;
 SELECT * INTO approval FROM orio_gas.hosted_wallet_close_approvals WHERE approval_digest=p_approval_digest;
 IF NOT FOUND THEN RAISE EXCEPTION 'No matching hosted wallet gas command'; END IF;
 SELECT c.transaction_id INTO STRICT tx
 FROM orio_gas.base_close_commands c JOIN orio_gas.reservations r USING(transaction_id)
 WHERE c.approval_digest=approval.command_digest AND c.login_role=session_user FOR UPDATE OF r;
 IF approval.expires_at<=clock_timestamp()
    AND NOT EXISTS(SELECT FROM orio_gas.closures WHERE transaction_id=tx)
 THEN RAISE EXCEPTION 'Wallet gas approval expired before posting'; END IF;
 RETURN orio_gas.apply_bound_base_close(approval.command_digest);
END $$;
REVOKE ALL ON FUNCTION orio_gas.apply_hosted_wallet_close(text) FROM PUBLIC;

CREATE ROLE orio_base_wallet_gas_stager NOLOGIN IN ROLE rds_iam;
CREATE ROLE orio_base_wallet_gas_worker NOLOGIN IN ROLE rds_iam;
GRANT CONNECT ON DATABASE orio_base_ledger TO orio_base_wallet_gas_stager,orio_base_wallet_gas_worker;
GRANT USAGE ON SCHEMA orio_gas TO orio_base_wallet_gas_stager,orio_base_wallet_gas_worker;
GRANT EXECUTE ON FUNCTION orio_gas.stage_hosted_wallet_close(jsonb) TO orio_base_wallet_gas_stager;
GRANT EXECUTE ON FUNCTION orio_gas.apply_hosted_wallet_close(text) TO orio_base_wallet_gas_worker;
DO $$ BEGIN
 IF has_function_privilege('orio_base_wallet_gas_worker','orio_gas.apply_bound_base_close(text)','EXECUTE')
    OR has_function_privilege('orio_base_wallet_gas_stager','orio_gas.apply_bound_base_close(text)','EXECUTE')
    OR has_function_privilege('orio_base_wallet_gas_stager','orio_gas.apply_hosted_wallet_close(text)','EXECUTE')
    OR has_function_privilege('orio_base_wallet_gas_worker','orio_gas.stage_hosted_wallet_close(jsonb)','EXECUTE')
    OR EXISTS(SELECT FROM unnest(ARRAY['orio_base_wallet_gas_stager','orio_base_wallet_gas_worker']) role_name
      WHERE has_table_privilege(role_name,'orio_gas.hosted_wallet_close_approvals','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
         OR has_table_privilege(role_name,'orio_gas.base_close_commands','SELECT,INSERT,UPDATE,DELETE,TRUNCATE'))
 THEN RAISE EXCEPTION 'Hosted wallet gas access exceeds the bound closure'; END IF;
END $$;
COMMIT;
