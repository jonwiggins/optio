-- Keep encrypted signing keys out of the trigger rows returned to clients.
-- The API moves existing plaintext keys at boot, with its encryption key.
CREATE TABLE trigger_signing_keys (
  trigger_id uuid PRIMARY KEY REFERENCES workflow_triggers(id) ON DELETE CASCADE,
  ciphertext bytea NOT NULL,
  iv bytea NOT NULL,
  auth_tag bytea NOT NULL,
  alg smallint NOT NULL
);
