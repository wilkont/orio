BEGIN;
SET LOCAL search_path = pg_catalog;
DO $$ BEGIN
 IF current_database() <> 'orio_base_gas_qualification' THEN
  RAISE EXCEPTION 'Base gas closer requires its disposable qualification database';
 END IF;
END $$;

CREATE ROLE orio_base_gas_closer NOLOGIN;
-- A worker can select an admitted command for its login by approval digest.
-- The private preparer binds all receipt evidence and amounts before invocation.
CREATE TABLE orio_gas.base_close_commands(
 login_role name NOT NULL,
 transaction_id text PRIMARY KEY REFERENCES orio_gas.reservations,
 quote_digest text NOT NULL CHECK(quote_digest ~ '^[a-f0-9]{64}$'),
 signed_payload_digest text NOT NULL CHECK(signed_payload_digest ~ '^[a-f0-9]{64}$'),
 policy_digest text NOT NULL CHECK(policy_digest ~ '^[a-f0-9]{64}$'),
 cost jsonb NOT NULL,
 expires_at timestamptz NOT NULL,
 approval_digest text NOT NULL UNIQUE CHECK(approval_digest ~ '^[a-f0-9]{64}$')
);
CREATE INDEX base_close_commands_login ON orio_gas.base_close_commands(login_role);
CREATE TRIGGER immutable_base_close_command BEFORE UPDATE OR DELETE ON orio_gas.base_close_commands
 FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER immutable_base_close_commands_truncate BEFORE TRUNCATE ON orio_gas.base_close_commands
 FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation();

CREATE FUNCTION orio_gas.apply_bound_base_close(p_approval_digest text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
 cmd orio_gas.base_close_commands;
 q jsonb; op jsonb; prior orio_gas.closures; existing orio_gas.costs;
 execution numeric; l1 numeric; other_fee numeric; total numeric; maximum numeric; payment_maximum numeric;
 reimbursement numeric; refund numeric; remainder numeric; numerator numeric; denominator numeric;
 tid text; ownerasset text; reimb_account text; expense_ref text; result jsonb; expense_seq bigint; closure_seq bigint; entries jsonb;
BEGIN
 IF p_approval_digest IS NOT NULL AND p_approval_digest !~ '^[a-f0-9]{64}$'
 THEN RAISE EXCEPTION 'Invalid Base gas command identity'; END IF;
 BEGIN
  SELECT * INTO STRICT cmd FROM orio_gas.base_close_commands WHERE login_role=session_user
    AND (p_approval_digest IS NULL OR approval_digest=p_approval_digest);
 EXCEPTION
  WHEN no_data_found THEN RAISE EXCEPTION 'No current bound Base gas command';
  WHEN too_many_rows THEN RAISE EXCEPTION 'Exact Base gas approval digest is required';
 END;
 SELECT quote INTO STRICT q FROM orio_gas.reservations WHERE transaction_id=cmd.transaction_id FOR UPDATE;
 IF q->>'chainId' IS DISTINCT FROM '8453' OR q->>'digest' IS DISTINCT FROM cmd.quote_digest
   OR q->>'paymentMethod' IS DISTINCT FROM 'PREPAID' OR jsonb_typeof(q->'operations') IS DISTINCT FROM 'array'
   OR jsonb_array_length(q->'operations')<>1 OR q->>'transactionId' IS DISTINCT FROM cmd.transaction_id
   OR coalesce(q->>'ownerRef','') !~ '^0x[0-9a-f]{40}$' OR coalesce(q->>'paymentAsset','') !~ '^[A-Za-z0-9:_-]{1,100}$'
   OR cmd.transaction_id !~ '^[A-Za-z0-9:_./-]{1,180}$' THEN RAISE EXCEPTION 'Bound Base quote mismatch'; END IF;
 op := q->'operations'->0;
 IF jsonb_typeof(cmd.cost) IS DISTINCT FROM 'object'
   OR (SELECT count(*) FROM jsonb_object_keys(cmd.cost))<>7
   OR NOT (cmd.cost ?& array['operationId','executionRef','evidenceDigest','outcome','executionWei','l1DataWei','otherNetworkWei'])
   OR cmd.cost->>'outcome' IS DISTINCT FROM 'SUCCESS' OR cmd.cost->>'operationId' IS DISTINCT FROM op->>'operationId'
   OR cmd.cost->>'operationId' !~ '^[A-Za-z0-9:_./-]{1,180}$'
   OR cmd.cost->>'evidenceDigest' !~ '^[a-f0-9]{64}$'
   OR cmd.cost->>'executionRef' !~ '^eip155:8453:userop:[a-f0-9]{64}$'
   OR EXISTS (SELECT 1 FROM jsonb_each(cmd.cost) f WHERE jsonb_typeof(f.value) <> 'string')
   OR NOT EXISTS (
     SELECT 1 FROM orio_gas.execution_bindings b JOIN orio_gas.submissions s USING(transaction_id,operation_id)
     JOIN orio_gas.signing_preparations p ON p.transaction_id=b.transaction_id AND p.operation_id=b.operation_id AND p.prepared_ref=s.execution_ref
     WHERE b.transaction_id=cmd.transaction_id AND b.operation_id=op->>'operationId'
       AND b.execution_ref=cmd.cost->>'executionRef' AND b.signed_payload_digest=cmd.signed_payload_digest
   ) THEN RAISE EXCEPTION 'Invalid bound successful Base fee evidence'; END IF;
 IF EXISTS (
   SELECT 1 FROM unnest(array[cmd.cost->>'executionWei',cmd.cost->>'l1DataWei',cmd.cost->>'otherNetworkWei',
     q->>'maximumNetworkWei',q->>'maximumPaymentUnits',q->'rate'->>'unitsNumerator',q->'rate'->>'weiDenominator',
     op->>'executionGasLimit',op->>'maxFeePerGasWei',op->>'l1DataFeeCapWei',op->>'otherNetworkFeeCapWei']) amount
   WHERE amount IS NULL OR amount !~ '^(0|[1-9][0-9]{0,77})$'
 ) THEN RAISE EXCEPTION 'Invalid bound Base fee units'; END IF;
 execution:=(cmd.cost->>'executionWei')::numeric;
 l1:=(cmd.cost->>'l1DataWei')::numeric;
 other_fee:=(cmd.cost->>'otherNetworkWei')::numeric;
 total:=execution+l1+other_fee;
 maximum:=(q->>'maximumNetworkWei')::numeric;
 payment_maximum:=(q->>'maximumPaymentUnits')::numeric;
 numerator:=(q->'rate'->>'unitsNumerator')::numeric;
 denominator:=(q->'rate'->>'weiDenominator')::numeric;
 IF total<=0 OR total>maximum OR numerator<=0 OR denominator<=0
   OR execution>(op->>'executionGasLimit')::numeric*(op->>'maxFeePerGasWei')::numeric
   OR l1>(op->>'l1DataFeeCapWei')::numeric OR other_fee>(op->>'otherNetworkFeeCapWei')::numeric
   THEN RAISE EXCEPTION 'Base fee limits require review'; END IF;
 reimbursement:=div(total*numerator,denominator);
 refund:=payment_maximum-reimbursement;
 remainder:=maximum-total;
 IF reimbursement<=0 OR refund<0 THEN RAISE EXCEPTION 'Base payment limits require review'; END IF;
 result:=jsonb_build_object('status','SETTLED','actualNetworkWei',total::text,'chargeUnits',reimbursement::text,
   'refundUnits',refund::text,'remainderNumerator',mod(total*numerator,denominator)::text,
   'remainderDenominator',denominator::text,'reasons','[]'::jsonb);
 SELECT * INTO prior FROM orio_gas.closures WHERE transaction_id=cmd.transaction_id;
 SELECT * INTO existing FROM orio_gas.costs WHERE transaction_id=cmd.transaction_id AND operation_id=op->>'operationId';
 IF prior.transaction_id IS NOT NULL OR existing.transaction_id IS NOT NULL THEN
   IF prior.kind IS DISTINCT FROM 'SETTLED' OR prior.policy_digest IS DISTINCT FROM cmd.policy_digest OR prior.result IS DISTINCT FROM result
       OR existing.evidence IS DISTINCT FROM cmd.cost OR existing.expense_sequence IS NULL THEN
     RAISE EXCEPTION 'Conflicting or partial Base gas closure';
   END IF;
   RETURN result;
 END IF;
 -- An expired command may confirm a matching prior commit, but cannot post.
 IF cmd.expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'Bound Base gas command expired before posting'; END IF;
 tid:=encode(sha256(convert_to(to_jsonb(cmd.transaction_id)::text,'UTF8')),'hex');
 ownerasset:=encode(sha256(convert_to(replace(jsonb_build_array(q->>'ownerRef',q->>'paymentAsset')::text,', ',','),'UTF8')),'hex');
 reimb_account:='gas_reimbursement_'||encode(sha256(convert_to(to_jsonb(q->>'paymentAsset')::text,'UTF8')),'hex');
 PERFORM orio_ledger.create_account('gas_network_expense_8453','native:8453:ETH','debit',false);
 entries:=jsonb_build_array(jsonb_build_object('accountId','gas_network_expense_8453','side','debit','units',total::text),
   jsonb_build_object('accountId','gas_eth_held_'||tid,'side','credit','units',total::text));
 expense_ref:='gas_cost:'||encode(sha256(convert_to(replace(jsonb_build_array(cmd.transaction_id,op->>'operationId')::text,', ',','),'UTF8')),'hex');
 expense_seq:=(orio_ledger.post_journal(expense_ref,expense_ref,'Actual Base gas expenditure',entries)).sequence;
 INSERT INTO orio_gas.costs VALUES(cmd.transaction_id,op->>'operationId',cmd.cost,expense_seq);
 PERFORM orio_ledger.create_account(reimb_account,q->>'paymentAsset','credit',false);
 SELECT jsonb_agg(posting ORDER BY ordinal) INTO entries
 FROM unnest(array[
  jsonb_build_object('accountId','gas_held_'||tid,'side','debit','units',payment_maximum::text),
  jsonb_build_object('accountId','gas_prepaid_'||ownerasset,'side','credit','units',refund::text),
  jsonb_build_object('accountId',reimb_account,'side','credit','units',reimbursement::text),
  jsonb_build_object('accountId','gas_eth_available_8453','side','debit','units',remainder::text),
  jsonb_build_object('accountId','gas_eth_held_'||tid,'side','credit','units',remainder::text)
 ]) WITH ORDINALITY p(posting,ordinal) WHERE p.posting->>'units'<>'0';
 closure_seq:=(orio_ledger.post_journal('gas_close:'||tid,'gas_close:'||tid,'Gas reimbursement and unused prepayment credit',entries)).sequence;
 INSERT INTO orio_gas.closures VALUES(cmd.transaction_id,'SETTLED',result,cmd.policy_digest,closure_seq);
 RETURN result;
END $$;
REVOKE ALL ON orio_gas.base_close_commands FROM PUBLIC;
REVOKE ALL ON FUNCTION orio_gas.apply_bound_base_close(text) FROM PUBLIC;
GRANT USAGE ON SCHEMA orio_gas TO orio_base_gas_closer;
GRANT EXECUTE ON FUNCTION orio_gas.apply_bound_base_close(text) TO orio_base_gas_closer;
COMMIT;
