function flattenReport(auditId, report) {
    if (!Array.isArray(report)) {
        throw new TypeError("The accessibility report must contain a page array.");
    }

    const rows = [];
    for (const page of report) {
        if (typeof page?.page !== "string" || !Array.isArray(page.violations)) {
            throw new TypeError("The accessibility report contains an invalid page entry.");
        }
        for (const violation of page.violations) {
            if (typeof violation?.id !== "string"
                || !violation.id
                || typeof violation.description !== "string"
                || !violation.description
                || !Array.isArray(violation.nodes)) {
                throw new TypeError("The accessibility report contains an invalid violation entry.");
            }
            for (const node of violation.nodes) {
                if (!node || typeof node !== "object") {
                    throw new TypeError("The accessibility report contains an invalid violation node.");
                }
                rows.push([
                    auditId,
                    page.page,
                    violation.id,
                    typeof violation.impact === "string" && violation.impact
                        ? violation.impact
                        : "unknown",
                    violation.description,
                    node.html ?? null,
                    Array.isArray(node.target) ? node.target.join(", ") : null,
                    node.failureSummary ?? null,
                    violation.helpUrl ?? null
                ]);
            }
        }
    }
    return rows;
}

export class AuditResultsConflictError extends Error {
    constructor() {
        super("Stored audit results differ from this report. Existing results were preserved; create a new audit for a new scan.");
        this.name = "AuditResultsConflictError";
    }
}

function existingRowsMatch(existingRows, expectedRows) {
    if (existingRows.length !== expectedRows.length) {
        return false;
    }
    return existingRows.every((row, index) => {
        const existingValues = [
            row.url,
            row.wcag_rule,
            row.severity,
            row.description,
            row.html_snippet,
            row.css_target,
            row.failure_summary,
            row.help_url
        ];
        return JSON.stringify(existingValues) === JSON.stringify(expectedRows[index].slice(1));
    });
}

export async function persistAuditResults(pool, auditId, report) {
    const rows = flattenReport(auditId, report);
    const client = await pool.connect();
    let failedRollbackError;

    try {
        await client.query("BEGIN");
        const auditLock = await client.query(
            "SELECT id FROM audit_history WHERE id = $1 FOR UPDATE",
            [auditId]
        );
        if (!auditLock.rows.length) {
            throw new Error("The audit no longer exists.");
        }

        const existingResult = await client.query(
            `SELECT url, wcag_rule, severity, description, html_snippet, css_target,
                    failure_summary, help_url
             FROM audit_results
             WHERE audit_id = $1
             ORDER BY id ASC`,
            [auditId]
        );
        if (existingResult.rows.length) {
            if (!existingRowsMatch(existingResult.rows, rows)) {
                throw new AuditResultsConflictError();
            }
            await client.query("COMMIT");
            return rows.length;
        }

        for (const values of rows) {
            await client.query(
                `INSERT INTO audit_results
                 (audit_id, url, wcag_rule, severity, description, html_snippet, css_target, failure_summary, help_url)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
                values
            );
        }
        await client.query("COMMIT");
        return rows.length;
    } catch (error) {
        try {
            await client.query("ROLLBACK");
        } catch (rollbackError) {
            failedRollbackError = rollbackError;
            throw new AggregateError(
                [error, rollbackError],
                "Audit result persistence failed and rollback could not be confirmed."
            );
        }
        throw error;
    } finally {
        client.release(failedRollbackError);
    }
}
