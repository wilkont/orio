-- Included by the hosted gas installer after the shared closure routines.
-- The worker receives only the hosted entry point, which also reconciles ETH.
CREATE TABLE orio_gas.hosted_company_close_evidence(
  approval_digest text PRIMARY KEY REFERENCES orio_gas.base_close_commands(approval_digest),
  native_transaction_hash text NOT NULL UNIQUE CHECK(native_transaction_hash ~ '^0x[a-f0-9]{64}$'),
  evidence_digest text NOT NULL CHECK(evidence_digest ~ '^[a-f0-9]{64}$'),
  relayer text NOT NULL CHECK(relayer ~ '^0x[a-f0-9]{40}$' AND relayer <> '0x'||repeat('0',40)),
  entry_point_debit_wei numeric(78,0) NOT NULL CHECK(entry_point_debit_wei >= 0),
  network_expense_wei numeric(78,0) NOT NULL CHECK(network_expense_wei > 0),
  settlement_kind text NOT NULL CHECK(settlement_kind IN ('SUCCESS','COMPANY_PAID_OUTER_REVERT','COMPANY_PAID_USEROP_REVERT'))
);
CREATE TABLE orio_gas.hosted_company_close_receipts(
  approval_digest text PRIMARY KEY REFERENCES orio_gas.hosted_company_close_evidence,
  treasury_journal_sequence bigint UNIQUE REFERENCES orio_ledger.journals(sequence)
);
REVOKE ALL ON orio_gas.hosted_company_close_evidence,orio_gas.hosted_company_close_receipts FROM PUBLIC;
DO $$ DECLARE table_name text; BEGIN
  FOREACH table_name IN ARRAY ARRAY['hosted_company_close_evidence','hosted_company_close_receipts'] LOOP
    EXECUTE format('CREATE TRIGGER immutable_rows BEFORE UPDATE OR DELETE ON orio_gas.%I
      FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation()',table_name);
    EXECUTE format('CREATE TRIGGER immutable_table BEFORE TRUNCATE ON orio_gas.%I
      FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation()',table_name);
  END LOOP;
END $$;

-- The private staging workload verifies the signed approval and both providers.
-- This boundary independently binds that admission to the installed ledger.
CREATE FUNCTION orio_gas.stage_hosted_company_close(p jsonb) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  command orio_gas.base_close_commands;
  proof orio_gas.hosted_company_close_evidence;
  stored_quote jsonb;
  deadline timestamptz;
  expense numeric;
  debit numeric;
  cost jsonb;
BEGIN
  IF session_user <> 'orio_base_gas_stage_worker'
     OR jsonb_typeof(p) IS DISTINCT FROM 'object'
     OR NOT (p ?& array['transactionId','quoteDigest','signedPayloadDigest','policyDigest','cost','expiresAt',
       'approvalDigest','contractSetDigest','firstProvider','secondProvider','nativeTransactionHash','relayer',
       'entryPointDebitWei','networkExpenseWei','settlementKind'])
    THEN RAISE EXCEPTION 'Invalid hosted gas admission'; END IF;
  cost := p->'cost';
  IF (SELECT count(*) FROM jsonb_object_keys(p))<>15
     OR EXISTS(SELECT FROM jsonb_each(p) f WHERE f.key<>'cost' AND jsonb_typeof(f.value)<>'string')
     OR EXISTS(SELECT FROM unnest(array[p->>'quoteDigest',p->>'signedPayloadDigest',p->>'policyDigest',
           p->>'approvalDigest',p->>'contractSetDigest']) d WHERE d !~ '^[a-f0-9]{64}$' OR d=repeat('0',64))
     OR p->>'transactionId' !~ '^[A-Za-z0-9:_./-]{1,180}$'
     OR p->>'expiresAt' !~ '^[1-9][0-9]{12}$'
     OR p->>'nativeTransactionHash' !~ '^0x[a-f0-9]{64}$'
     OR p->>'relayer' !~ '^0x[a-f0-9]{40}$'
     OR p->>'settlementKind' NOT IN ('SUCCESS','COMPANY_PAID_OUTER_REVERT','COMPANY_PAID_USEROP_REVERT')
     OR jsonb_typeof(cost) IS DISTINCT FROM 'object'
    THEN RAISE EXCEPTION 'Invalid hosted gas admission'; END IF;
  IF (SELECT count(*) FROM jsonb_object_keys(cost))<>7
     OR NOT (cost ?& array['operationId','executionRef','evidenceDigest','outcome','executionWei','l1DataWei','otherNetworkWei'])
     OR EXISTS(SELECT FROM jsonb_each(cost) f WHERE jsonb_typeof(f.value)<>'string')
     OR cost->>'outcome' NOT IN ('SUCCESS','REVERT') OR cost->>'evidenceDigest' !~ '^[a-f0-9]{64}$'
     OR cost->>'executionRef' !~ '^eip155:8453:userop:[a-f0-9]{64}$'
     OR EXISTS(SELECT FROM unnest(array[p->>'entryPointDebitWei',p->>'networkExpenseWei',
           cost->>'executionWei',cost->>'l1DataWei',cost->>'otherNetworkWei']) n WHERE n !~ '^(0|[1-9][0-9]{0,77})$')
    THEN RAISE EXCEPTION 'Invalid hosted gas fee evidence'; END IF;
  debit := (p->>'entryPointDebitWei')::numeric;
  expense := (p->>'networkExpenseWei')::numeric;
  IF (debit=0) IS DISTINCT FROM (p->>'settlementKind'='COMPANY_PAID_OUTER_REVERT')
     OR (cost->>'outcome'='SUCCESS') IS DISTINCT FROM (p->>'settlementKind'='SUCCESS')
     OR expense<=0 OR expense<>(cost->>'executionWei')::numeric+(cost->>'l1DataWei')::numeric+(cost->>'otherNetworkWei')::numeric
    THEN RAISE EXCEPTION 'Hosted treasury evidence does not match Base network expense'; END IF;

  SELECT quote INTO stored_quote FROM orio_gas.reservations WHERE transaction_id=p->>'transactionId' FOR UPDATE;
  deadline := to_timestamp((p->>'expiresAt')::bigint/1000.0);
  IF NOT FOUND OR stored_quote->>'chainId' IS DISTINCT FROM '8453' OR stored_quote->>'digest' IS DISTINCT FROM p->>'quoteDigest'
     OR stored_quote->>'paymentMethod' IS DISTINCT FROM 'PREPAID'
     OR jsonb_typeof(stored_quote->'operations') IS DISTINCT FROM 'array'
     OR jsonb_array_length(stored_quote->'operations')<>1
     OR (stored_quote->'operations'->0->>'operationId') IS DISTINCT FROM cost->>'operationId'
     OR deadline<=clock_timestamp() OR deadline>clock_timestamp()+interval '15 minutes'
     OR NOT EXISTS(
       SELECT FROM orio_gas.execution_bindings b JOIN orio_gas.submissions s USING(transaction_id,operation_id)
       JOIN orio_gas.signing_preparations prep ON prep.transaction_id=b.transaction_id AND prep.operation_id=b.operation_id
         AND prep.prepared_ref=s.execution_ref
       WHERE b.transaction_id=p->>'transactionId' AND b.operation_id=cost->>'operationId'
         AND b.execution_ref=cost->>'executionRef' AND b.signed_payload_digest=p->>'signedPayloadDigest')
    THEN RAISE EXCEPTION 'Hosted gas admission differs from the committed authorization'; END IF;
  IF NOT EXISTS(
    SELECT FROM orio_autonomous.base_import_bindings b
    JOIN orio_autonomous.base_install_commands c USING(deployment_id,contract_set_digest,activation_digest)
    JOIN orio_autonomous.base_install_receipts r USING(authorization_id)
    JOIN orio_autonomous.base_writer_evidence e USING(authorization_id)
    WHERE b.login_role='orio_base_ledger_worker' AND b.contract_set_digest=p->>'contractSetDigest'
      AND r.receipt->>'status'='HOSTED_BASE_LEDGER_INSTALL_RECORDED'
      AND e.runtime_manifest_sha256=b.contract_set_digest
      AND e.first_provider=p->>'firstProvider' AND e.second_provider=p->>'secondProvider')
    THEN RAISE EXCEPTION 'Hosted gas admission differs from the installed Base deployment'; END IF;

  SELECT * INTO command FROM orio_gas.base_close_commands WHERE transaction_id=p->>'transactionId';
  IF FOUND THEN
    SELECT * INTO proof FROM orio_gas.hosted_company_close_evidence WHERE approval_digest=command.approval_digest;
    IF NOT FOUND OR
       (command.login_role,command.quote_digest,command.signed_payload_digest,command.policy_digest,command.cost,command.expires_at,
        command.approval_digest,proof.native_transaction_hash,proof.evidence_digest,proof.relayer,proof.entry_point_debit_wei,
        proof.network_expense_wei,proof.settlement_kind)
       IS DISTINCT FROM ('orio_base_gas_close_worker'::name,p->>'quoteDigest',p->>'signedPayloadDigest',p->>'policyDigest',cost,deadline,
        p->>'approvalDigest',p->>'nativeTransactionHash',cost->>'evidenceDigest',p->>'relayer',debit,expense,p->>'settlementKind')
      THEN RAISE EXCEPTION 'Conflicting hosted gas admission'; END IF;
    RETURN command.approval_digest;
  END IF;
  INSERT INTO orio_gas.base_close_commands VALUES('orio_base_gas_close_worker',p->>'transactionId',p->>'quoteDigest',
    p->>'signedPayloadDigest',p->>'policyDigest',cost,deadline,p->>'approvalDigest');
  INSERT INTO orio_gas.hosted_company_close_evidence VALUES(p->>'approvalDigest',p->>'nativeTransactionHash',
    cost->>'evidenceDigest',p->>'relayer',debit,expense,p->>'settlementKind');
  RETURN p->>'approvalDigest';
END $$;
REVOKE ALL ON FUNCTION orio_gas.stage_hosted_company_close(jsonb) FROM PUBLIC;

CREATE FUNCTION orio_gas.apply_hosted_company_close(p_approval_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  command orio_gas.base_close_commands;
  proof orio_gas.hosted_company_close_evidence;
  receipt orio_gas.hosted_company_close_receipts;
  stored_quote jsonb;
  previous orio_gas.closures;
  previous_cost orio_gas.costs;
  result jsonb;
  prior_closure boolean;
  company_paid_revert boolean;
  net numeric;
  posting_units text;
  relayer_account text;
  external_ref text;
  transfer_sequence bigint;
  transaction_digest text;
  owner_asset_digest text;
  failure_sequence bigint;
  entry_point_remainder numeric;
  failure_postings jsonb;
BEGIN
  SELECT * INTO command FROM orio_gas.base_close_commands
    WHERE login_role=session_user AND approval_digest=p_approval_digest;
  IF NOT FOUND THEN RAISE EXCEPTION 'No current bound Base gas command'; END IF;
  SELECT quote INTO STRICT stored_quote FROM orio_gas.reservations WHERE transaction_id=command.transaction_id FOR UPDATE;

  SELECT * INTO proof FROM orio_gas.hosted_company_close_evidence WHERE approval_digest=p_approval_digest;
  IF NOT FOUND OR proof.evidence_digest IS DISTINCT FROM command.cost->>'evidenceDigest'
    THEN RAISE EXCEPTION 'No matching hosted Base gas treasury evidence'; END IF;
  net := proof.entry_point_debit_wei - proof.network_expense_wei;
  company_paid_revert := proof.settlement_kind<>'SUCCESS';
  IF (proof.entry_point_debit_wei=0) IS DISTINCT FROM (proof.settlement_kind='COMPANY_PAID_OUTER_REVERT')
     OR (command.cost->>'outcome'='REVERT') IS DISTINCT FROM company_paid_revert
    THEN RAISE EXCEPTION 'Hosted Base outcome differs from treasury evidence'; END IF;
  SELECT * INTO receipt FROM orio_gas.hosted_company_close_receipts WHERE approval_digest=p_approval_digest;
  prior_closure := EXISTS(SELECT FROM orio_gas.closures WHERE transaction_id=command.transaction_id);
  IF prior_closure IS DISTINCT FROM (receipt.approval_digest IS NOT NULL)
     OR (prior_closure AND ((company_paid_revert OR net=0) IS DISTINCT FROM (receipt.treasury_journal_sequence IS NULL)))
    THEN RAISE EXCEPTION 'Incomplete hosted Base gas closure'; END IF;

  IF company_paid_revert THEN
    result := jsonb_build_object('status','COMPANY_PAID_BUNDLE_REVERT','actualNetworkWei',proof.network_expense_wei::text,
      'chargeUnits','0','refundUnits',stored_quote->>'maximumPaymentUnits','customerCharged',false);
    SELECT * INTO previous_cost FROM orio_gas.costs WHERE transaction_id=command.transaction_id
      AND operation_id=command.cost->>'operationId';
    IF prior_closure THEN
      SELECT * INTO STRICT previous FROM orio_gas.closures WHERE transaction_id=command.transaction_id;
      IF previous.kind IS DISTINCT FROM 'SETTLED' OR previous.policy_digest IS DISTINCT FROM command.policy_digest
         OR previous.result IS DISTINCT FROM result OR previous_cost.evidence IS DISTINCT FROM command.cost
         OR previous_cost.expense_sequence IS DISTINCT FROM previous.journal_sequence
        THEN RAISE EXCEPTION 'Conflicting hosted Base company-paid closure'; END IF;
      RETURN result;
    END IF;
    IF previous_cost.transaction_id IS NOT NULL OR command.expires_at<=clock_timestamp()
      THEN RAISE EXCEPTION 'Hosted Base company-paid command expired or partially posted'; END IF;
    transaction_digest := encode(sha256(convert_to(to_jsonb(command.transaction_id)::text,'UTF8')),'hex');
    owner_asset_digest := encode(sha256(convert_to(replace(jsonb_build_array(
      stored_quote->>'ownerRef',stored_quote->>'paymentAsset')::text,', ',','),'UTF8')),'hex');
    relayer_account := 'gas_base_relayer_eth_'||proof.relayer;
    PERFORM orio_ledger.create_account(relayer_account,'native:8453:ETH','debit',false);
    PERFORM orio_ledger.create_account('gas_network_expense_8453','native:8453:ETH','debit',false);
    external_ref := 'gas_company_bundle_revert:'||transaction_digest;
    entry_point_remainder := (stored_quote->>'maximumNetworkWei')::numeric-proof.entry_point_debit_wei;
    SELECT jsonb_agg(posting ORDER BY ordinal) INTO failure_postings FROM unnest(array[
        jsonb_build_object('accountId','gas_held_'||transaction_digest,'side','debit','units',stored_quote->>'maximumPaymentUnits'),
        jsonb_build_object('accountId','gas_prepaid_'||owner_asset_digest,'side','credit','units',stored_quote->>'maximumPaymentUnits'),
        jsonb_build_object('accountId','gas_eth_held_'||transaction_digest,'side','credit','units',stored_quote->>'maximumNetworkWei'),
        jsonb_build_object('accountId','gas_eth_available_8453','side',CASE WHEN entry_point_remainder<0 THEN 'credit' ELSE 'debit' END,
          'units',abs(entry_point_remainder)::text),
        jsonb_build_object('accountId','gas_network_expense_8453','side','debit','units',proof.network_expense_wei::text),
        jsonb_build_object('accountId',relayer_account,'side',CASE WHEN net<0 THEN 'credit' ELSE 'debit' END,'units',abs(net)::text)
      ]) WITH ORDINALITY p(posting,ordinal) WHERE p.posting->>'units'<>'0';
    failure_sequence := (orio_ledger.post_journal(external_ref,external_ref,
      'Company-paid Base failure and full gas prepayment refund',failure_postings)).sequence;
    INSERT INTO orio_gas.costs VALUES(command.transaction_id,command.cost->>'operationId',command.cost,failure_sequence);
    INSERT INTO orio_gas.closures VALUES(command.transaction_id,'SETTLED',result,command.policy_digest,failure_sequence);
    INSERT INTO orio_gas.hosted_company_close_receipts VALUES(p_approval_digest,NULL);
    RETURN result;
  END IF;

  result := orio_gas.apply_bound_base_close(p_approval_digest);
  IF result->>'actualNetworkWei' IS DISTINCT FROM proof.network_expense_wei::text
    THEN RAISE EXCEPTION 'Hosted Base network cost differs from treasury evidence'; END IF;
  IF prior_closure THEN RETURN result; END IF;

  -- The shared closure books the full network expense against the held
  -- EntryPoint ETH. Reconcile the difference to the company's relayer account.
  IF net<>0 THEN
    posting_units := abs(net)::text;
    relayer_account := 'gas_base_relayer_eth_'||proof.relayer;
    PERFORM orio_ledger.create_account(relayer_account,'native:8453:ETH','debit',false);
    external_ref := 'gas_company_relayer:'||encode(sha256(convert_to(to_jsonb(command.transaction_id)::text,'UTF8')),'hex');
    transfer_sequence := (orio_ledger.post_journal(external_ref,external_ref,'Company EntryPoint and relayer ETH reconciliation',
      jsonb_build_array(
        jsonb_build_object('accountId','gas_eth_available_8453','side',CASE WHEN net>0 THEN 'credit' ELSE 'debit' END,'units',posting_units),
        jsonb_build_object('accountId',relayer_account,'side',CASE WHEN net>0 THEN 'debit' ELSE 'credit' END,'units',posting_units)
      ))).sequence;
  END IF;
  INSERT INTO orio_gas.hosted_company_close_receipts VALUES(p_approval_digest,transfer_sequence);
  RETURN result;
END $$;
REVOKE EXECUTE ON FUNCTION orio_gas.apply_bound_base_close(text) FROM orio_base_gas_closer;
REVOKE ALL ON FUNCTION orio_gas.apply_hosted_company_close(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION orio_gas.apply_hosted_company_close(text) TO orio_base_gas_closer;
