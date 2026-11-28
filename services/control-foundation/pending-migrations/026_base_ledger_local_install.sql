BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '2s';
DO $$ BEGIN
 IF current_database()<>'orio_base_ledger_qualification' THEN
  RAISE EXCEPTION 'Base ledger installation requires the isolated local qualification database';
 END IF;
 IF NOT pg_try_advisory_xact_lock(1869771119,1903322476) THEN
  RAISE EXCEPTION 'Competing maintenance';
 END IF;
END $$;

-- Offline verifier authenticity is the responsibility of the trusted staging
-- owner. The installer receives one fixed command, not staging authority.
CREATE ROLE orio_base_ledger_installer NOLOGIN;
CREATE TABLE orio_autonomous.base_install_commands (
 installer name PRIMARY KEY CHECK (installer='orio_base_ledger_install_worker'),
 authorization_id text NOT NULL UNIQUE CHECK (authorization_id ~ '^[a-f0-9]{64}$' AND authorization_id<>repeat('0',64)),
 authorization_digest text NOT NULL UNIQUE CHECK (authorization_digest ~ '^[a-f0-9]{64}$' AND authorization_digest<>repeat('0',64)),
 readback_digest text NOT NULL CHECK (readback_digest ~ '^[a-f0-9]{64}$' AND readback_digest<>repeat('0',64)),
 deployment_id text NOT NULL UNIQUE REFERENCES orio_autonomous.deployments(id),
 contract_set_digest text NOT NULL CHECK (contract_set_digest ~ '^[a-f0-9]{64}$' AND contract_set_digest<>repeat('0',64)),
 activation_digest text NOT NULL CHECK (activation_digest ~ '^[a-f0-9]{64}$' AND activation_digest<>repeat('0',64)),
 configuration jsonb NOT NULL CHECK (jsonb_typeof(configuration)='object'),
 initial_state jsonb NOT NULL CHECK (jsonb_typeof(initial_state)='object'),
 activation_block numeric(78,0) NOT NULL CHECK (activation_block>0),
 activation_log numeric(78,0) NOT NULL CHECK (activation_log>=0),
 readback_observed_at_ms bigint NOT NULL CHECK (readback_observed_at_ms>=0),
 issued_at_ms bigint NOT NULL CHECK (issued_at_ms>=0),
 expires_at_ms bigint NOT NULL CHECK (expires_at_ms>issued_at_ms AND expires_at_ms-issued_at_ms<=86400000)
);
CREATE TABLE orio_autonomous.base_install_receipts (
 authorization_id text PRIMARY KEY REFERENCES orio_autonomous.base_install_commands(authorization_id),
 receipt jsonb NOT NULL CHECK(jsonb_typeof(receipt)='object')
);
CREATE TRIGGER immutable_base_install_command BEFORE UPDATE OR DELETE ON orio_autonomous.base_install_commands
 FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER immutable_base_install_command_truncate BEFORE TRUNCATE ON orio_autonomous.base_install_commands
 FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER immutable_base_install_receipt BEFORE UPDATE OR DELETE ON orio_autonomous.base_install_receipts
 FOR EACH ROW EXECUTE FUNCTION orio_ledger.reject_mutation();
CREATE TRIGGER immutable_base_install_receipt_truncate BEFORE TRUNCATE ON orio_autonomous.base_install_receipts
 FOR EACH STATEMENT EXECUTE FUNCTION orio_ledger.reject_mutation();

-- The writer can only see a binding whose consumption receipt committed.
CREATE OR REPLACE FUNCTION orio_autonomous.base_release_binding() RETURNS TABLE (
 deployment_id text,contract_set_digest text,activation_digest text
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
 SELECT b.deployment_id,b.contract_set_digest,b.activation_digest FROM orio_autonomous.base_import_bindings b
 JOIN orio_autonomous.deployments d ON d.id=b.deployment_id
 JOIN orio_autonomous.base_install_commands c ON c.deployment_id=b.deployment_id
  AND c.contract_set_digest=b.contract_set_digest AND c.activation_digest=b.activation_digest
 JOIN orio_autonomous.base_install_receipts r ON r.authorization_id=c.authorization_id
 WHERE current_database()='orio_base_ledger_qualification' AND b.login_role=session_user
  AND session_user='orio_base_ledger_worker' AND d.configuration->>'chainId'='8453'
$$;

CREATE FUNCTION orio_autonomous.consume_bound_base_install() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog SET lock_timeout = '2s' AS $$
DECLARE
 cmd orio_autonomous.base_install_commands%ROWTYPE;
 opening orio_autonomous.deployments%ROWTYPE;
 now_ms bigint;
 result jsonb;
BEGIN
 IF current_database()<>'orio_base_ledger_qualification' OR session_user<>'orio_base_ledger_install_worker' THEN
  RAISE EXCEPTION 'Base ledger installer identity denied';
 END IF;
 SELECT * INTO cmd FROM orio_autonomous.base_install_commands WHERE installer=session_user FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'No staged Base ledger installation'; END IF;
 SELECT r.receipt INTO result FROM orio_autonomous.base_install_receipts r WHERE r.authorization_id=cmd.authorization_id;
 IF FOUND THEN
  IF NOT EXISTS (SELECT FROM orio_autonomous.base_import_bindings b
    WHERE b.login_role='orio_base_ledger_worker' AND b.deployment_id=cmd.deployment_id
      AND b.contract_set_digest=cmd.contract_set_digest AND b.activation_digest=cmd.activation_digest) THEN
   RAISE EXCEPTION 'Installed Base ledger binding no longer matches receipt';
  END IF;
  RETURN result;
 END IF;
 now_ms:=floor(extract(epoch FROM clock_timestamp())*1000)::bigint;
 IF now_ms<cmd.issued_at_ms OR now_ms>=cmd.expires_at_ms THEN
  RAISE EXCEPTION 'Base ledger installation permit outside authorization window';
 END IF;
 IF now_ms<cmd.readback_observed_at_ms OR now_ms-cmd.readback_observed_at_ms>300000 THEN
  RAISE EXCEPTION 'Base ledger installation readback is stale';
 END IF;
 SELECT * INTO STRICT opening FROM orio_autonomous.deployments WHERE id=cmd.deployment_id FOR UPDATE;
 IF opening.configuration IS DISTINCT FROM cmd.configuration OR opening.configuration->>'chainId' IS DISTINCT FROM '8453'
   OR opening.state IS DISTINCT FROM cmd.initial_state OR opening.state->>'phase' IS DISTINCT FROM 'GENESIS'
   OR opening.state->>'supplyAtoms' IS DISTINCT FROM '0' OR opening.state->>'reserveMasterUnits' IS DISTINCT FROM '0'
   OR opening.version<>0 OR opening.pending_units<>0 OR opening.company_units<>0
   OR opening.block_number<>cmd.activation_block OR opening.log_index<>cmd.activation_log
   OR EXISTS(SELECT FROM orio_autonomous.facts f WHERE f.deployment_id=cmd.deployment_id) THEN
  RAISE EXCEPTION 'Base ledger opening state changed before installation';
 END IF;
 INSERT INTO orio_autonomous.base_import_bindings(login_role,deployment_id,contract_set_digest,activation_digest)
  VALUES('orio_base_ledger_worker',cmd.deployment_id,cmd.contract_set_digest,cmd.activation_digest);
 now_ms:=floor(extract(epoch FROM clock_timestamp())*1000)::bigint;
 IF now_ms<cmd.issued_at_ms OR now_ms>=cmd.expires_at_ms OR
   now_ms<cmd.readback_observed_at_ms OR now_ms-cmd.readback_observed_at_ms>300000 THEN
  RAISE EXCEPTION 'Base ledger installation evidence expired before recording';
 END IF;
 result:=jsonb_build_object('status','LOCAL_BASE_LEDGER_INSTALL_RECORDED','authorizationId',cmd.authorization_id,
   'authorizationDigest',cmd.authorization_digest,'readbackDigest',cmd.readback_digest,
   'installedAtMs',now_ms::text,'financialExecutionEnabled',false);
 INSERT INTO orio_autonomous.base_install_receipts VALUES(cmd.authorization_id,result);
 RETURN result;
END $$;

REVOKE ALL ON orio_autonomous.base_install_commands,orio_autonomous.base_install_receipts FROM PUBLIC;
REVOKE ALL ON FUNCTION orio_autonomous.consume_bound_base_install() FROM PUBLIC;
GRANT USAGE ON SCHEMA orio_autonomous TO orio_base_ledger_installer;
GRANT EXECUTE ON FUNCTION orio_autonomous.consume_bound_base_install() TO orio_base_ledger_installer;
COMMIT;
