import assert from "node:assert/strict";
import { test } from "node:test";
import { storeAuditReport } from "../auditReports.js";
import { getCachedRecommendations } from "../recommendationCache.js";

class ReportPool {
    constructor() {
        this.records = new Map();
    }

    async query(sql, values) {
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
        if (sql.startsWith("UPDATE audit_reports")) {
            const [serializedRecommendations, reportHash, model, auditId] = values;
            const record = this.records.get(String(auditId));
            if (!record || record.report_hash !== reportHash) {
                return { rowCount: 0 };
            }
            record.recommendations = JSON.parse(serializedRecommendations);
            record.recommendations_report_hash = reportHash;
            record.recommendations_model = model;
            return { rowCount: 1 };
        }
        throw new Error(`Unexpected database query: ${sql}`);
    }
}

const report = [{
    page: "https://public.example/",
    violations: [{ id: "image-alt", nodes: [] }]
}];
const model = "test-model";
const initialRecommendations = [
    { issue: "Missing label", fix: "Add a descriptive label." }
];

async function createPoolWithReport(auditId = 301) {
    const pool = new ReportPool();
    await storeAuditReport(pool, auditId, report);
    return pool;
}

test("concurrent requests for one audit share one database-backed generation", async () => {
    const pool = await createPoolWithReport();
    let generationCount = 0;
    const generate = async () => {
        generationCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return initialRecommendations;
    };

    const [first, second] = await Promise.all([
        getCachedRecommendations(pool, 301, generate, model),
        getCachedRecommendations(pool, 301, generate, model)
    ]);

    assert.equal(generationCount, 1);
    assert.deepEqual(first, second);
});

test("saved recommendations survive service requests and avoid repeat generation", async () => {
    const pool = await createPoolWithReport(302);
    await getCachedRecommendations(pool, 302, async () => initialRecommendations, model);
    let repeatedGenerationCount = 0;

    const repeated = await getCachedRecommendations(pool, 302, async () => {
        repeatedGenerationCount += 1;
        return [];
    }, model);

    assert.deepEqual(repeated, initialRecommendations);
    assert.equal(repeatedGenerationCount, 0);
});

test("cache entries are regenerated when the AI model version changes", async () => {
    const pool = await createPoolWithReport(303);
    await getCachedRecommendations(pool, 303, async () => initialRecommendations, model);
    let generationCount = 0;

    const refreshed = await getCachedRecommendations(pool, 303, async () => {
        generationCount += 1;
        return [{ issue: "Updated", fix: "Use the current model." }];
    }, "new-test-model");

    assert.equal(generationCount, 1);
    assert.deepEqual(refreshed, [{ issue: "Updated", fix: "Use the current model." }]);
});

test("a report change during generation prevents caching mismatched recommendations", async () => {
    const pool = await createPoolWithReport(304);

    await assert.rejects(
        getCachedRecommendations(pool, 304, async () => {
            pool.records.get("304").report_hash = "f".repeat(64);
            return initialRecommendations;
        }, model),
        /report changed during recommendation generation/
    );
    assert.equal(pool.records.get("304").recommendations, null);
});

test("generator failures preserve the saved report and do not cache failure data", async () => {
    const pool = await createPoolWithReport(305);

    await assert.rejects(
        getCachedRecommendations(pool, 305, async () => {
            throw new Error("mock AI unavailable");
        }, model),
        /mock AI unavailable/
    );
    assert.deepEqual(pool.records.get("305").report, report);
    assert.equal(pool.records.get("305").recommendations, null);

    const recovered = await getCachedRecommendations(pool, 305, async () => [], model);
    assert.deepEqual(recovered, []);
});

test("invalid and incomplete recommendations are never cached", async () => {
    const pool = await createPoolWithReport(307);
    await assert.rejects(
        getCachedRecommendations(pool, 307, async () => [
            { issue: "Missing a fix" }
        ], model),
        /invalid response/
    );
    assert.equal(pool.records.get("307").recommendations, null);

    await assert.rejects(
        getCachedRecommendations(pool, 307, async () => [
            { issue: "Issue", fix: "x".repeat(4001) }
        ], model),
        /invalid response/
    );
    assert.equal(pool.records.get("307").recommendations, null);
});

test("recommendation generation requires an existing authorized audit report", async () => {
    const pool = new ReportPool();

    assert.equal(
        await getCachedRecommendations(pool, 306, async () => [], model),
        null
    );
});
