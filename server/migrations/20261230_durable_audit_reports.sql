-- Store raw axe reports and their model-versioned recommendation cache durably.
-- Apply only after reviewing the target database schema and migration history.

BEGIN;

CREATE TABLE IF NOT EXISTS audit_reports (
    audit_id BIGINT PRIMARY KEY
        REFERENCES audit_history (id)
        ON DELETE CASCADE,
    report JSONB NOT NULL
        CHECK (jsonb_typeof(report) = 'array'),
    report_hash TEXT NOT NULL
        CHECK (report_hash ~ '^[a-f0-9]{64}$'),
    recommendations JSONB,
    recommendations_report_hash TEXT,
    recommendations_model TEXT,
    CHECK (
        (
            recommendations IS NULL
            AND recommendations_report_hash IS NULL
            AND recommendations_model IS NULL
        )
        OR
        (
            recommendations IS NOT NULL
            AND jsonb_typeof(recommendations) = 'array'
            AND recommendations_report_hash IS NOT NULL
            AND recommendations_report_hash = report_hash
            AND recommendations_model IS NOT NULL
        )
    )
);

COMMIT;
