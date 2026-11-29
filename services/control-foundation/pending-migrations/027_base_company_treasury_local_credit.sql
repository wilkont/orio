BEGIN;
SET LOCAL search_path = pg_catalog;
DO $$ BEGIN
 IF current_database()<>'orio_base_treasury_qualification' THEN
  RAISE EXCEPTION 'Company Gas Treasury credit requires the disposable qualification database';
 END IF;
END $$;
CREATE ROLE orio_base_treasury_credit NOLOGIN;
CREATE TABLE orio_gas.base_company_credit_commands (
 login_role name PRIMARY KEY CHECK(login_role='orio_base_treasury_credit_worker'),
 authorization_id text NOT NULL UNIQUE CHECK(authorization_id ~ '^[a-f0-9]{64}$'),
 authorization_digest text NOT NULL UNIQUE CHECK(authorization_digest ~ '^[a-f0-9]{64}$'),
 receipt_ref text NOT NULL UNIQUE CHECK(receipt_ref ~ '^eip155:8453/tx:0x[0-9a-f]{64}/log:(0|[1-9][0-9]{0,77})$'),
 evidence_digest text NOT NULL CHECK(evidence_digest ~ '^[a-f0-9]{64}$'),
 deposit_wei numeric(78,0) NOT NULL CHECK(deposit_wei>0),
 deposit_before_wei numeric(78,0) NOT NULL CHECK(deposit_before_wei>=0),
 deposit_after_wei numeric(78,0) NOT NULL CHECK(deposit_after_wei=deposit_before_wei+deposit_wei),
 execution_fee_wei numeric(78,0) NOT NULL CHECK(execution_fee_wei>0),
 l1_fee_wei numeric(78,0) NOT NULL CHECK(l1_fee_wei>=0),
 operator_fee_wei numeric(78,0) NOT NULL CHECK(operator_fee_wei>=0)
);
CREATE TABLE orio_gas.base_company_credit_receipts (
 authorization_id text PRIMARY KEY REFERENCES orio_gas.base_company_credit_commands(authorization_id),
 journal_sequence bigint NOT NULL UNIQUE REFERENCES orio_ledger.journals,
 receipt jsonb NOT NULL
);
DO $$ DECLARE name text; BEGIN
 FOREACH name IN ARRAY ARRAY['base_company_credit_commands','base_company_credit_receipts'] LOOP
  EXECUTE format('CREATE TRIGGER immutable_rows BEFORE UPDATE OR DELETE ON orio_gas.%I FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation()',name);
  EXECUTE format('CREATE TRIGGER immutable_table BEFORE TRUNCATE ON orio_gas.%I FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation()',name);
 END LOOP;
END $$;
-- This isolated writer can only spend its staged journal allowance. The trusted
-- preparer must independently verify the signed permit and finalized receipt.
CREATE FUNCTION orio_gas.apply_bound_base_company_credit() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET lock_timeout='2s' AS $$
DECLARE
 cmd orio_gas.base_company_credit_commands%ROWTYPE;
 fee numeric;
 available numeric;
 seq bigint;
 result jsonb;
BEGIN
 IF current_database()<>'orio_base_treasury_qualification' OR session_user<>'orio_base_treasury_credit_worker' THEN
  RAISE EXCEPTION 'Company Gas Treasury credit identity denied';
 END IF;
 SELECT * INTO cmd FROM orio_gas.base_company_credit_commands WHERE login_role=session_user FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'No staged company Gas Treasury credit'; END IF;
 SELECT r.receipt INTO result FROM orio_gas.base_company_credit_receipts r WHERE r.authorization_id=cmd.authorization_id;
 IF FOUND THEN RETURN result; END IF;
 PERFORM 1 FROM orio_ledger.chain_head FOR UPDATE;
 IF EXISTS (SELECT FROM orio_gas.reservations WHERE quote->>'chainId'='8453') THEN
  RAISE EXCEPTION 'Initial company funding cannot post after Base gas reservations';
 END IF;
 SELECT units::numeric INTO available FROM orio_ledger.balances WHERE id='gas_eth_available_8453';
 IF coalesce(available,0)<>cmd.deposit_before_wei THEN RAISE EXCEPTION 'Company Gas Treasury opening balance changed'; END IF;
 fee:=cmd.execution_fee_wei+cmd.l1_fee_wei+cmd.operator_fee_wei;
 INSERT INTO orio_settlement.receipt_claims VALUES(cmd.receipt_ref,'gas-funding','company-treasury:'||cmd.authorization_id);
 PERFORM orio_ledger.create_account('gas_eth_available_8453','native:8453:ETH','debit',false);
 PERFORM orio_ledger.create_account('gas_company_setup_expense_8453','native:8453:ETH','debit',false);
 PERFORM orio_ledger.create_account('gas_company_contributed_capital_8453','native:8453:ETH','credit',false);
 SELECT (orio_ledger.post_journal('company-treasury:'||cmd.authorization_id,cmd.receipt_ref,
  'Company Base Gas Treasury capital and separately paid network expense',jsonb_build_array(
   jsonb_build_object('accountId','gas_eth_available_8453','side','debit','units',cmd.deposit_wei::text),
   jsonb_build_object('accountId','gas_company_setup_expense_8453','side','debit','units',fee::text),
   jsonb_build_object('accountId','gas_company_contributed_capital_8453','side','credit','units',(cmd.deposit_wei+fee)::text)
  ))).sequence INTO STRICT seq;
 IF NOT EXISTS(SELECT FROM orio_ledger.balances WHERE id='gas_eth_available_8453' AND units::numeric=cmd.deposit_after_wei) THEN
  RAISE EXCEPTION 'Company Gas Treasury deposit failed reconciliation';
 END IF;
 result:=jsonb_build_object('status','LOCAL_COMPANY_GAS_CREDIT_RECORDED','authorizationId',cmd.authorization_id,
   'evidenceDigest',cmd.evidence_digest,'journalSequence',seq::text,'depositWei',cmd.deposit_wei::text,
   'companyNetworkFeeWei',fee::text,'financialExecutionEnabled',false);
 INSERT INTO orio_gas.base_company_credit_receipts VALUES(cmd.authorization_id,seq,result);
 RETURN result;
END $$;
REVOKE ALL ON orio_gas.base_company_credit_commands,orio_gas.base_company_credit_receipts FROM PUBLIC;
REVOKE ALL ON FUNCTION orio_gas.apply_bound_base_company_credit() FROM PUBLIC;
GRANT USAGE ON SCHEMA orio_gas TO orio_base_treasury_credit;
GRANT EXECUTE ON FUNCTION orio_gas.apply_bound_base_company_credit() TO orio_base_treasury_credit;
COMMIT;
