import crypto from "node:crypto";

export const MAX_AUDIT_REPORT_BYTES = 2 * 1024 * 1024;

export class AuditReportConflictError extends Error {
    constructor() {
        super("Stored audit results differ from this report. Existing results were preserved; create a new audit for a new scan.");
        this.name = "AuditReportConflictError";
    }
}

export class AuditReportTooLargeError extends Error {
    constructor() {
        super("The accessibility report exceeds the per-audit storage limit.");
        this.name = "AuditReportTooLargeError";
    }
}

function validateAuditId(auditId) {
    const normalizedAuditId = String(auditId ?? "");
    if (!/^[1-9]\d*$/.test(normalizedAuditId)) {
        throw new TypeError("A valid audit ID is required.");
    }
    return normalizedAuditId;
}

function serializeReport(report) {
    if (!Array.isArray(report)
        || report.some((page) =>
            !page || typeof page.page !== "string" || !Array.isArray(page.violations))) {
        throw new TypeError("The accessibility report must contain valid page results.");
    }

    const serialized = JSON.stringify(report);
    if (Buffer.byteLength(serialized, "utf8") > MAX_AUDIT_REPORT_BYTES) {
        throw new AuditReportTooLargeError();
    }
    return serialized;
}

export async function storeAuditReport(pool, auditId, report) {
    const normalizedAuditId = validateAuditId(auditId);
    const serializedReport = serializeReport(report);
    const reportHash = crypto.createHash("sha256").update(serializedReport).digest("hex");
    const result = await pool.query(
        `INSERT INTO audit_reports (audit_id, report, report_hash)
         VALUES ($1, $2::jsonb, $3)
         ON CONFLICT (audit_id) DO UPDATE
         SET report = audit_reports.report
         WHERE audit_reports.report_hash = EXCLUDED.report_hash
         RETURNING audit_id`,
        [normalizedAuditId, serializedReport, reportHash]
    );

    if (result.rowCount !== 1) {
        throw new AuditReportConflictError();
    }
    return reportHash;
}

export async function loadAuditReport(pool, auditId) {
    const normalizedAuditId = validateAuditId(auditId);
    const result = await pool.query(
        `SELECT report, report_hash, recommendations,
                recommendations_report_hash, recommendations_model
         FROM audit_reports
         WHERE audit_id = $1`,
        [normalizedAuditId]
    );
    return result.rows[0] || null;
}

export function toAnalyticsReport(report) {
    if (!Array.isArray(report)) {
        throw new TypeError("The saved accessibility report is invalid.");
    }

    return report.map((page) => ({
        page: page.page,
        violations: page.violations.map((violation) => ({
            id: violation.id,
            impact: violation.impact,
            description: violation.description,
            helpUrl: violation.helpUrl,
            nodes: violation.nodes.map((node) => ({
                html: node.html,
                target: Array.isArray(node.target) ? node.target : [],
                failureSummary: node.failureSummary
            }))
        }))
    }));
}
