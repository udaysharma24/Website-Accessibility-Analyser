-- Add expiry for native email-verification tokens.
-- This migration has not been executed by this change. Review the target
-- schema and migration history, then apply through an approved procedure.
--
-- Existing plaintext verification tokens receive a one-day compatibility
-- window after migration. New tokens are stored as SHA-256 hex digests.

BEGIN;

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS verify_token_expires_at TIMESTAMPTZ;

UPDATE users
SET verify_token_expires_at = CURRENT_TIMESTAMP + INTERVAL '24 hours'
WHERE verified = false
  AND verify_token IS NOT NULL
  AND verify_token_expires_at IS NULL;

CREATE INDEX IF NOT EXISTS users_verify_token_idx
    ON users (verify_token)
    WHERE verify_token IS NOT NULL;

COMMIT;
