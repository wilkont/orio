-- The private stager verifies the signed receipt evidence and has no journal privilege.
CREATE FUNCTION orio_gas.stage_hosted_base_company_credit(p jsonb) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  prior orio_gas.base_company_credit_commands;
BEGIN
  IF session_user<>'orio_base_treasury_stage_worker' OR jsonb_typeof(p) IS DISTINCT FROM 'object'
     OR NOT (p ?& array['authorizationId','authorizationDigest','receiptRef','evidenceDigest','depositWei',
       'depositBeforeWei','depositAfterWei','executionFeeWei','l1FeeWei','operatorFeeWei',
       'contractSetDigest','firstProvider','secondProvider'])
    THEN RAISE EXCEPTION 'Invalid hosted company Gas Treasury admission'; END IF;
  IF (SELECT count(*) FROM jsonb_object_keys(p))<>13
     OR EXISTS(SELECT FROM jsonb_each(p) field WHERE jsonb_typeof(field.value)<>'string')
     OR EXISTS(SELECT FROM unnest(array[p->>'authorizationId',p->>'authorizationDigest',
        p->>'evidenceDigest',p->>'contractSetDigest']) d WHERE d !~ '^[a-f0-9]{64}$' OR d=repeat('0',64))
     OR p->>'receiptRef' !~ '^eip155:8453/tx:0x[0-9a-f]{64}/log:(0|[1-9][0-9]{0,77})$'
     OR EXISTS(SELECT FROM unnest(array[p->>'depositWei',p->>'depositBeforeWei',p->>'depositAfterWei',
        p->>'executionFeeWei',p->>'l1FeeWei',p->>'operatorFeeWei']) n WHERE n !~ '^(0|[1-9][0-9]{0,77})$')
     OR p->>'depositBeforeWei'<>'0' OR p->>'depositWei'='0' OR p->>'depositAfterWei'<>p->>'depositWei'
     OR p->>'executionFeeWei'='0'
    THEN RAISE EXCEPTION 'Invalid initial company Gas Treasury funding evidence'; END IF;
  IF NOT EXISTS(
    SELECT FROM orio_autonomous.base_import_bindings b
    JOIN orio_autonomous.base_install_commands c USING(deployment_id,contract_set_digest,activation_digest)
    JOIN orio_autonomous.base_install_receipts r USING(authorization_id)
    JOIN orio_autonomous.base_writer_evidence e USING(authorization_id)
    WHERE b.login_role='orio_base_ledger_worker' AND b.contract_set_digest=p->>'contractSetDigest'
      AND r.receipt->>'status'='HOSTED_BASE_LEDGER_INSTALL_RECORDED' AND e.runtime_manifest_sha256=b.contract_set_digest
      AND e.first_provider=p->>'firstProvider' AND e.second_provider=p->>'secondProvider')
    THEN RAISE EXCEPTION 'Company treasury evidence differs from the installed Base deployment'; END IF;

  INSERT INTO orio_gas.base_company_credit_commands VALUES('orio_base_treasury_credit_worker',
    p->>'authorizationId',p->>'authorizationDigest',p->>'receiptRef',p->>'evidenceDigest',
    (p->>'depositWei')::numeric,(p->>'depositBeforeWei')::numeric,(p->>'depositAfterWei')::numeric,
    (p->>'executionFeeWei')::numeric,(p->>'l1FeeWei')::numeric,(p->>'operatorFeeWei')::numeric)
    ON CONFLICT DO NOTHING;
  SELECT * INTO STRICT prior FROM orio_gas.base_company_credit_commands
    WHERE login_role='orio_base_treasury_credit_worker';
  IF (prior.authorization_id,prior.authorization_digest,prior.receipt_ref,prior.evidence_digest,prior.deposit_wei::text,
      prior.deposit_before_wei::text,prior.deposit_after_wei::text,prior.execution_fee_wei::text,prior.l1_fee_wei::text,prior.operator_fee_wei::text)
     IS DISTINCT FROM (p->>'authorizationId',p->>'authorizationDigest',p->>'receiptRef',p->>'evidenceDigest',p->>'depositWei',
       p->>'depositBeforeWei',p->>'depositAfterWei',p->>'executionFeeWei',p->>'l1FeeWei',p->>'operatorFeeWei')
    THEN RAISE EXCEPTION 'Conflicting hosted company Gas Treasury admission'; END IF;
  RETURN prior.authorization_id;
END $$;
REVOKE ALL ON FUNCTION orio_gas.stage_hosted_base_company_credit(jsonb) FROM PUBLIC;
