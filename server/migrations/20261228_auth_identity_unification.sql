-- Migration record: canonical Google identity and audit ownership.
-- Status: these schema changes were manually applied to the
-- auth-unification-staging Neon branch before this file was added.
-- Do not blindly rerun this file on staging or production. Review the
-- target schema and migration history, then apply only through an approved
-- deployment procedure.
--
-- The existing users_email_unique_idx is intentionally preserved and is not
-- recreated, altered, or dropped by this migration.

BEGIN;

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS google_id TEXT;

ALTER TABLE users
    ALTER COLUMN password DROP NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS users_google_id_unique_idx
    ON users (google_id)
    WHERE google_id IS NOT NULL;

DO $migration$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'users_auth_method_check'
          AND conrelid = 'users'::regclass
    ) THEN
        ALTER TABLE users
            ADD CONSTRAINT users_auth_method_check
            CHECK (password IS NOT NULL OR google_id IS NOT NULL);
    END IF;
END;
$migration$;

DO $migration$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'audit_history_user_id_fkey'
          AND conrelid = 'audit_history'::regclass
    ) THEN
        ALTER TABLE audit_history
            ADD CONSTRAINT audit_history_user_id_fkey
            FOREIGN KEY (user_id)
            REFERENCES users (id)
            ON DELETE RESTRICT;
    END IF;
END;
$migration$;

CREATE INDEX IF NOT EXISTS audit_history_user_id_idx
    ON audit_history (user_id);

COMMIT;
