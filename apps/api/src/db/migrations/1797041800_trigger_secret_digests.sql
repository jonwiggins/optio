-- Self-secret receivers only compare a bearer token. Keep its digest in
-- the existing redacted field. Generic webhooks need the actual HMAC key.
UPDATE workflow_triggers
SET config = jsonb_set(config, '{secret}', jsonb_build_object(
  'sha256', encode(sha256(convert_to(config->>'secret', 'UTF8')), 'hex')
))
WHERE type IN ('pylon', 'alertmanager', 'datadog', 'jenkins')
  AND jsonb_typeof(config->'secret') = 'string'
  AND config->>'secret' <> '';
