import assert from "node:assert/strict";
import { test } from "node:test";
import {
    AuditReportConflictError,
    AuditReportTooLargeError,
    loadAuditReport,
    MAX_AUDIT_REPORT_BYTES,
    storeAuditReport,
    toAnalyticsReport
} from "../auditReports.js";

class ReportPool {
    constructor() {
        this.records = new Map();
        this.statements = [];
    }

    async query(sql, values) {
        this.statements.push({ sql, values });
        if (sql.startsWith("INSERT INTO audit_reports")) {
            const [auditId, serializedReport, reportHash] = values;
            const current = this.records.get(String(auditId));
            if (current && current.report_hash !== reportHash) {
                return { rowCount: 0, rows: [] };
            }
            if (!current) {
                this.records.set(String(auditId), {
                    report: JSON.parse(serializedReport),
                    report_hash: reportHash,
                    recommendations: null,
                    recommendations_report_hash: null,
                    recommendations_model: null
                });
            }
            return { rowCount: 1, rows: [{ audit_id: auditId }] };
        }
        if (sql.includes("FROM audit_reports")) {
            const record = this.records.get(String(values[0]));
            return { rows: record ? [structuredClone(record)] : [] };
        }
        throw new Error(`Unexpected database query: ${sql}`);
    }
}

const sampleReport = [{
    page: "https://public.example/",
    violations: [{
        id: "image-alt",
        impact: "serious",
        description: "Images need text alternatives.",
        help: "Images must have alternate text.",
        helpUrl: "https://axe.example/image-alt",
        nodes: [{
            html: "<img>",
            target: ["img"],
            failureSummary: "Missing alt text."
        }]
    }]
}];

test("audit reports are stored durably and identical retries are idempotent", async () => {
    const pool = new ReportPool();
    const hash = await storeAuditReport(pool, 41, sampleReport);

    assert.equal(await storeAuditReport(pool, "41", sampleReport), hash);
    assert.equal(pool.statements.filter(({ sql }) =>
        sql.startsWith("INSERT INTO audit_reports")).length, 2);
    assert.deepEqual((await loadAuditReport(pool, 41)).report, sampleReport);
});

test("an audit ID cannot overwrite a different saved report", async () => {
    const pool = new ReportPool();
    await storeAuditReport(pool, 42, sampleReport);
    const changedReport = structuredClone(sampleReport);
    changedReport[0].page = "https://public.example/changed";

    await assert.rejects(
        storeAuditReport(pool, 42, changedReport),
        (error) => error instanceof AuditReportConflictError
    );
    assert.equal((await loadAuditReport(pool, 42)).report[0].page, sampleReport[0].page);
});

test("oversized reports fail before database storage", async () => {
    const pool = new ReportPool();
    const report = [{
        page: "https://public.example/",
        violations: [{ detail: "x".repeat(MAX_AUDIT_REPORT_BYTES) }]
    }];

    await assert.rejects(
        storeAuditReport(pool, 43, report),
        (error) => error instanceof AuditReportTooLargeError
    );
    assert.equal(pool.statements.length, 0);
});

test("analytics response preserves its established result shape without raw AI-only fields", () => {
    const response = toAnalyticsReport(sampleReport);

    assert.deepEqual(response, [{
        page: "https://public.example/",
        violations: [{
            id: "image-alt",
            impact: "serious",
            description: "Images need text alternatives.",
            helpUrl: "https://axe.example/image-alt",
            nodes: [{
                html: "<img>",
                target: ["img"],
                failureSummary: "Missing alt text."
            }]
        }]
    }]);
});

test("audit report storage rejects malformed IDs and page data", async () => {
    const pool = new ReportPool();

    await assert.rejects(storeAuditReport(pool, "../42", sampleReport), /valid audit ID/);
    await assert.rejects(
        storeAuditReport(pool, 44, [{ page: "https://public.example/" }]),
        /valid page results/
    );
    assert.equal(pool.statements.length, 0);
});
