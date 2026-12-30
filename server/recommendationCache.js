import { loadAuditReport } from "./auditReports.js";
import { isValidRecommendations } from "./AI_accessibilityFixes.js";

const inFlightByPool = new WeakMap();

function validRecommendations(value) {
    return isValidRecommendations(value);
}

function getPoolOperations(pool) {
    let operations = inFlightByPool.get(pool);
    if (!operations) {
        operations = new Map();
        inFlightByPool.set(pool, operations);
    }
    return operations;
}

export function getCachedRecommendations(pool, auditId, generate, model) {
    if (!pool || !/^[1-9]\d*$/.test(String(auditId ?? ""))
        || typeof generate !== "function"
        || typeof model !== "string"
        || !model) {
        throw new TypeError("A database pool, valid audit ID, generator, and model are required.");
    }

    const operations = getPoolOperations(pool);
    const key = String(auditId);
    const existing = operations.get(key);
    if (existing) {
        return existing;
    }

    const operation = (async () => {
        const record = await loadAuditReport(pool, auditId);
        if (!record) {
            return null;
        }

        if (validRecommendations(record.recommendations)
            && record.recommendations_report_hash === record.report_hash
            && record.recommendations_model === model) {
            return record.recommendations;
        }

        const recommendations = await generate(record.report);
        if (!validRecommendations(recommendations)) {
            throw new Error("The recommendation generator returned an invalid response.");
        }

        const currentRecord = await loadAuditReport(pool, auditId);
        if (!currentRecord || currentRecord.report_hash !== record.report_hash) {
            throw new Error("The accessibility report changed during recommendation generation.");
        }

        const saved = await pool.query(
            `UPDATE audit_reports
             SET recommendations = $1::jsonb,
                 recommendations_report_hash = $2,
                 recommendations_model = $3
             WHERE audit_id = $4 AND report_hash = $2`,
            [
                JSON.stringify(recommendations),
                record.report_hash,
                model,
                String(auditId)
            ]
        );
        if (saved.rowCount !== 1) {
            throw new Error("The accessibility report changed before recommendations could be saved.");
        }
        return recommendations;
    })();

    operations.set(key, operation);
    return operation.finally(() => {
        if (operations.get(key) === operation) {
            operations.delete(key);
        }
    });
}
