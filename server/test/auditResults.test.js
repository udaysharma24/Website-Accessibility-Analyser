import assert from "node:assert/strict";
import { test } from "node:test";
import { persistAuditResults } from "../auditResults.js";

class TransactionPool {
    constructor({ failOnInsert = null, failRollback = false } = {}) {
        this.failOnInsert = failOnInsert;
        this.failRollback = failRollback;
        this.insertCount = 0;
        this.pendingRows = [];
        this.committedRows = [];
        this.statements = [];
        this.releasedWith = null;
    }

    async connect() {
        return {
            query: async (sql, values) => {
                this.statements.push({ sql, values });
                if (sql === "BEGIN") {
                    this.pendingRows = [];
                } else if (sql.includes("FROM audit_history")) {
                    return { rows: [{ id: values[0] }] };
                } else if (sql.includes("FROM audit_results")) {
                    return {
                        rows: this.committedRows
                            .filter((row) => String(row[0]) === String(values[0]))
                            .map((row, index) => ({
                                id: index + 1,
                                url: row[1],
                                wcag_rule: row[2],
                                severity: row[3],
                                description: row[4],
                                html_snippet: row[5],
                                css_target: row[6],
                                failure_summary: row[7],
                                help_url: row[8]
                            }))
                    };
                } else if (sql.startsWith("INSERT INTO audit_results")) {
                    this.insertCount += 1;
                    if (this.insertCount === this.failOnInsert) {
                        throw new Error("simulated insert failure");
                    }
                    this.pendingRows.push(values);
                } else if (sql === "COMMIT") {
                    this.committedRows.push(...this.pendingRows);
                    this.pendingRows = [];
                } else if (sql === "ROLLBACK") {
                    if (this.failRollback) {
                        throw new Error("simulated rollback failure");
                    }
                    this.pendingRows = [];
                }
                return { rowCount: 1 };
            },
            release: (error) => {
                this.releasedWith = error || null;
            }
        };
    }
}

const multiPageReport = [
    {
        page: "https://example.com/",
        violations: [{
            id: "image-alt",
            impact: "serious",
            description: "Images must have alternate text.",
            helpUrl: "https://dequeuniversity.com/rules/axe/4.10/image-alt",
            nodes: [
                { html: "<img src='a.png'>", target: ["img:nth-child(1)"], failureSummary: "Missing alt." },
                { html: "<img src='b.png'>", target: ["img:nth-child(2)"], failureSummary: "Missing alt." }
            ]
        }]
    },
    {
        page: "https://example.com/about",
        violations: [{
            id: "button-name",
            impact: "critical",
            description: "Buttons must have discernible text.",
            helpUrl: "https://dequeuniversity.com/rules/axe/4.10/button-name",
            nodes: [
                { html: "<button></button>", target: ["button"], failureSummary: "No accessible name." }
            ]
        }]
    }
];

test("persists all multi-page violations using the existing url column", async () => {
    const pool = new TransactionPool();
    const insertedCount = await persistAuditResults(pool, 34, multiPageReport);
    const inserts = pool.statements.filter(({ sql }) => sql.startsWith("INSERT INTO audit_results"));

    assert.equal(insertedCount, 3);
    assert.equal(pool.committedRows.length, 3);
    assert.deepEqual(inserts.map(({ values }) => values[1]), [
        "https://example.com/",
        "https://example.com/",
        "https://example.com/about"
    ]);
    assert.match(inserts[0].sql, /\(audit_id, url, wcag_rule, severity/);
    assert.doesNotMatch(inserts[0].sql, /\bpage_url\b/);
    assert.deepEqual(inserts[0].values, [
        34,
        "https://example.com/",
        "image-alt",
        "serious",
        "Images must have alternate text.",
        "<img src='a.png'>",
        "img:nth-child(1)",
        "Missing alt.",
        "https://dequeuniversity.com/rules/axe/4.10/image-alt"
    ]);
    const retryCount = await persistAuditResults(pool, 34, multiPageReport);
    assert.equal(retryCount, 3);
    assert.equal(pool.committedRows.length, 3);
    assert.equal(pool.statements.filter(({ sql }) => sql.startsWith("INSERT INTO audit_results")).length, 3);
    assert.equal(pool.statements.filter(({ sql }) => sql === "COMMIT").length, 2);
    assert.equal(pool.releasedWith, null);
});

test("a repeated audit ID cannot overwrite a different persisted report", async () => {
    const pool = new TransactionPool();
    await persistAuditResults(pool, 39, multiPageReport);
    const savedRows = [...pool.committedRows];
    const changedReport = structuredClone(multiPageReport);
    changedReport[0].page = "https://example.com/changed";

    await assert.rejects(
        persistAuditResults(pool, 39, changedReport),
        /Stored audit results differ/
    );
    assert.deepEqual(pool.committedRows, savedRows);
    assert.equal(pool.statements.at(-1).sql, "ROLLBACK");
});

test("maps nullable node fields and missing severity to schema-safe values", async () => {
    const pool = new TransactionPool();
    await persistAuditResults(pool, 35, [{
        page: "https://example.com/contact",
        violations: [{
            id: "custom-rule",
            impact: null,
            description: "A test description.",
            nodes: [{ html: null, target: null, failureSummary: null }]
        }]
    }]);

    assert.deepEqual(pool.committedRows[0], [
        35,
        "https://example.com/contact",
        "custom-rule",
        "unknown",
        "A test description.",
        null,
        null,
        null,
        null
    ]);
});

test("a database insert failure rolls back every pending result row", async () => {
    const pool = new TransactionPool({ failOnInsert: 2 });
    await assert.rejects(
        persistAuditResults(pool, 36, multiPageReport),
        /simulated insert failure/
    );
    assert.equal(pool.pendingRows.length, 0);
    assert.equal(pool.committedRows.length, 0);
    assert.equal(pool.statements.at(-1).sql, "ROLLBACK");
    assert.equal(pool.releasedWith, null);
});

test("a rollback failure is surfaced and the unhealthy client is released", async () => {
    const pool = new TransactionPool({ failOnInsert: 1, failRollback: true });
    await assert.rejects(
        persistAuditResults(pool, 37, multiPageReport),
        (error) => error instanceof AggregateError
            && error.errors.length === 2
            && /rollback could not be confirmed/.test(error.message)
    );
    assert.ok(pool.releasedWith instanceof Error);
});

test("invalid report data is rejected before opening a database transaction", async () => {
    let connectCalled = false;
    const pool = {
        async connect() {
            connectCalled = true;
            throw new Error("connect should not be called");
        }
    };
    await assert.rejects(
        persistAuditResults(pool, 38, [{ page: "https://example.com", violations: [null] }]),
        /invalid violation entry/
    );
    assert.equal(connectCalled, false);
});
