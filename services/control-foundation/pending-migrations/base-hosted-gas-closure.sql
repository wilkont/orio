-- Included by the hosted gas installer after the shared closure routines.
-- The worker receives only the hosted entry point, which also reconciles ETH.
CREATE TABLE orio_gas.hosted_company_close_evidence(
  approval_digest text PRIMARY KEY REFERENCES orio_gas.base_close_commands(approval_digest),
  native_transaction_hash text NOT NULL UNIQUE CHECK(native_transaction_hash ~ '^0x[a-f0-9]{64}$'),
  evidence_digest text NOT NULL CHECK(evidence_digest ~ '^[a-f0-9]{64}$'),
  relayer text NOT NULL CHECK(relayer ~ '^0x[a-f0-9]{40}$' AND relayer <> '0x'||repeat('0',40)),
  entry_point_debit_wei numeric(78,0) NOT NULL CHECK(entry_point_debit_wei > 0),
  network_expense_wei numeric(78,0) NOT NULL CHECK(network_expense_wei > 0)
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

CREATE FUNCTION orio_gas.apply_hosted_company_close(p_approval_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  command orio_gas.base_close_commands;
  proof orio_gas.hosted_company_close_evidence;
  receipt orio_gas.hosted_company_close_receipts;
  result jsonb;
  prior_closure boolean;
  net numeric;
  posting_units text;
  relayer_account text;
  external_ref text;
  transfer_sequence bigint;
BEGIN
  SELECT * INTO command FROM orio_gas.base_close_commands
    WHERE login_role=session_user AND approval_digest=p_approval_digest;
  IF NOT FOUND THEN RAISE EXCEPTION 'No current bound Base gas command'; END IF;
  PERFORM 1 FROM orio_gas.reservations WHERE transaction_id=command.transaction_id FOR UPDATE;

  SELECT * INTO proof FROM orio_gas.hosted_company_close_evidence WHERE approval_digest=p_approval_digest;
  IF NOT FOUND OR proof.evidence_digest IS DISTINCT FROM command.cost->>'evidenceDigest'
    THEN RAISE EXCEPTION 'No matching hosted Base gas treasury evidence'; END IF;
  net := proof.entry_point_debit_wei - proof.network_expense_wei;
  SELECT * INTO receipt FROM orio_gas.hosted_company_close_receipts WHERE approval_digest=p_approval_digest;
  prior_closure := EXISTS(SELECT FROM orio_gas.closures WHERE transaction_id=command.transaction_id);
  IF prior_closure IS DISTINCT FROM (receipt.approval_digest IS NOT NULL)
     OR (prior_closure AND ((net=0) IS DISTINCT FROM (receipt.treasury_journal_sequence IS NULL)))
    THEN RAISE EXCEPTION 'Incomplete hosted Base gas closure'; END IF;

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
