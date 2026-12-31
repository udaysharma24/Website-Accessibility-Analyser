import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
    createDomainRequest,
    getAuthenticatedCustomer,
    getScanPolicy,
    listCustomerDomainRequests,
    reviewDomainRequest
} from "../domainAuthorization.js";

const demoHosts = new Set(["demo.example.com", "docs.example.com"]);
const migrationUrl = new URL(
    "../migrations/20261230_customer_domain_authorization.sql",
    import.meta.url
);

function policyPool(grantsByUser) {
    const calls = [];
    return {
        calls,
        async query(sql, values) {
            calls.push({ sql, values });
            return { rows: grantsByUser[String(values[0])] || [] };
        }
    };
}

test("customer scan policies separate target hosts from approved supporting resources", async () => {
    const pool = policyPool({
        17: [
            { hostname: "site.example.com", scope: "target" },
            { hostname: "other.example.com", scope: "target" },
            { hostname: "cdn.example.net", scope: "resource" }
        ]
    });
    const policy = await getScanPolicy(pool, {
        targetUrl: "https://site.example.com",
        userId: "17",
        demoHosts
    });

    assert.deepEqual(policy.targetHosts, ["site.example.com", "other.example.com"]);
    assert.deepEqual(policy.resourceHosts, ["site.example.com", "cdn.example.net"]);
    assert.equal(Object.isFrozen(policy), true);
    assert.equal(Object.isFrozen(policy.resourceHosts), true);
    assert.deepEqual(pool.calls[0].values, ["17"]);
    assert.match(pool.calls[0].sql, /WHERE grant_row\.user_id = \$1/);
});

test("one customer's target grant does not authorize another account or a guest", async () => {
    const pool = policyPool({
        17: [{ hostname: "site.example.com", scope: "target" }],
        18: [{ hostname: "other.example.com", scope: "target" }]
    });

    await assert.rejects(
        getScanPolicy(pool, {
            targetUrl: "https://site.example.com",
            userId: "18",
            demoHosts
        }),
        { code: "DOMAIN_NOT_APPROVED", status: 403 }
    );
    await assert.rejects(
        getScanPolicy(pool, {
            targetUrl: "https://site.example.com",
            userId: null,
            demoHosts
        }),
        { code: "DOMAIN_NOT_APPROVED", status: 403 }
    );
});

test("resource-only grants cannot authorize top-level target scans", async () => {
    const pool = policyPool({
        17: [{ hostname: "cdn.example.net", scope: "resource" }]
    });

    await assert.rejects(
        getScanPolicy(pool, {
            targetUrl: "https://cdn.example.net/",
            userId: "17",
            demoHosts
        }),
        (error) => {
            assert.equal(error.code, "DOMAIN_NOT_APPROVED");
            assert.equal(error.status, 403);
            assert.match(error.message, /supporting resource/i);
            return true;
        }
    );
});

test("approved request with missing or inactive grant returns DOMAIN_GRANT_INACTIVE", async () => {
    const pool = {
        async query(sql) {
            if (sql.includes("FROM customer_domain_requests")) {
                return { rows: [{ status: "approved", grant_id: null, revoked_at: null }] };
            }
            return { rows: [] };
        }
    };

    await assert.rejects(
        getScanPolicy(pool, {
            targetUrl: "https://approved-missing.example.com/",
            userId: "17",
            demoHosts
        }),
        { code: "DOMAIN_GRANT_INACTIVE", status: 403 }
    );
});

test("revoked request returns DOMAIN_GRANT_REVOKED distinctly from never-approved domains", async () => {
    const pool = {
        async query(sql) {
            if (sql.includes("FROM customer_domain_requests")) {
                return { rows: [{ status: "revoked", grant_id: "5", revoked_at: "2026-12-30T10:00:00Z" }] };
            }
            return { rows: [] };
        }
    };

    await assert.rejects(
        getScanPolicy(pool, {
            targetUrl: "https://revoked.example.com/",
            userId: "17",
            demoHosts
        }),
        { code: "DOMAIN_GRANT_REVOKED", status: 403 }
    );
});

test("listCustomerDomainRequests surfaces active grant status alongside request status", async () => {
    let capturedSql = "";
    const pool = {
        async query(sql) {
            capturedSql = sql;
            return {
                rows: [{
                    id: "1",
                    hostname: "site.example.com",
                    requested_scope: "target",
                    status: "approved",
                    grant_active: true
                }]
            };
        }
    };
    const rows = await listCustomerDomainRequests(pool, "17");
    assert.match(capturedSql, /LEFT JOIN customer_domain_grants/);
    assert.match(capturedSql, /grant_active/);
    assert.equal(rows[0].grant_active, true);
});

test("Super Admin role does not bypass explicit domain grant authorization", async () => {
    const pool = policyPool({
        13: []
    });

    await assert.rejects(
        getScanPolicy(pool, {
            targetUrl: "https://customer-site.example.com/",
            userId: "13",
            role: "super_admin",
            demoHosts
        }),
        { code: "DOMAIN_NOT_APPROVED", status: 403 }
    );
    assert.match(pool.calls[0].sql, /WHERE grant_row\.user_id = \$1/);
});

test("revoked grants are absent from newly created scan policies", async () => {
    const pool = policyPool({
        17: [{ hostname: "site.example.com", scope: "target" }]
    });
    const before = await getScanPolicy(pool, {
        targetUrl: "https://site.example.com",
        userId: "17",
        demoHosts
    });
    assert.equal(before.targetHostname, "site.example.com");

    pool.calls.length = 0;
    const revokedPool = policyPool({ 17: [] });
    await assert.rejects(
        getScanPolicy(revokedPool, {
            targetUrl: "https://site.example.com",
            userId: "17",
            demoHosts
        }),
        { code: "DOMAIN_NOT_APPROVED" }
    );
});

test("environment demo authorization remains separate and can be used by guests", async () => {
    const pool = policyPool({});
    const policy = await getScanPolicy(pool, {
        targetUrl: "https://demo.example.com",
        userId: null,
        demoHosts
    });
    assert.equal(policy.authorizationType, "environment_demo");
    assert.deepEqual(policy.targetHosts, [...demoHosts]);
    assert.deepEqual(policy.resourceHosts, [...demoHosts]);
    assert.equal(pool.calls.length, 0);
});

test("guests and unverified users cannot request customer-specific authorization", () => {
    assert.equal(getAuthenticatedCustomer({ session: {} }).code, "AUTHENTICATION_REQUIRED");
    const identity = getAuthenticatedCustomer({
        session: { userId: "17", authenticated: true, authMethod: "google" },
        user: { id: 17, verified: false }
    });
    assert.equal(identity.allowed, false);
    assert.equal(identity.code, "VERIFIED_ACCOUNT_REQUIRED");
});

test("domain requests store normalized exact hostnames and reject duplicate active requests", async () => {
    let inserted;
    const pool = {
        async query(_sql, values) {
            inserted = values;
            return { rows: [{ id: "1", hostname: values[2], requested_scope: values[4] }] };
        }
    };
    const request = await createDomainRequest(pool, "17", {
        companyName: "Example Company",
        hostname: "WWW.Example.com",
        scope: "target",
        justification: "We need to assess our public customer website for accessibility."
    });
    assert.equal(request.hostname, "www.example.com");
    assert.equal(inserted[0], "17");

    await assert.rejects(
        createDomainRequest({
            async query() {
                const error = new Error("duplicate active request");
                error.code = "23505";
                error.constraint = "customer_domain_requests_active_unique_idx";
                throw error;
            }
        }, "17", {
            companyName: "Example Company",
            hostname: "www.example.com",
            justification: "We need to assess our public customer website for accessibility."
        }),
        { code: "DOMAIN_REQUEST_ALREADY_ACTIVE", status: 409 }
    );
});

test("application hostname validation rejects IPv4 literals, including public addresses", async () => {
    await assert.rejects(
        createDomainRequest({ async query() { throw new Error("must not insert"); } }, "17", {
            companyName: "Example Company",
            hostname: "8.8.8.8",
            justification: "We need to assess our public customer website for accessibility."
        }),
        { code: "INVALID_DOMAIN" }
    );
});

test("migration enforces matching request identity for grants and administrator audit rows", async () => {
    const sql = (await readFile(migrationUrl, "utf8")).replace(/\r\n/g, "\n");
    const identity = "id, requesting_user_id, hostname, requested_scope";
    assert.ok(sql.includes(`UNIQUE (${identity})`));
    assert.ok(sql.includes(
        `FOREIGN KEY (request_id, user_id, hostname, scope)
                REFERENCES customer_domain_requests (
                    ${identity}
                )`
    ));
    assert.ok(sql.includes(
        `FOREIGN KEY (request_id, requesting_user_id, hostname, scope)
                REFERENCES customer_domain_requests (
                    ${identity}
                )`
    ));
});

test("the SQL hostname pattern accepts DNS names and rejects malformed labels", async () => {
    const sql = (await readFile(migrationUrl, "utf8")).replace(/\r\n/g, "\n");
    const patterns = [...sql.matchAll(/hostname ~ '([^']+)'/g)]
        .map((match) => match[1]);
    assert.equal(patterns.length, 2);
    assert.equal(patterns[0], patterns[1]);
    const sqlRegex = new RegExp(patterns[0].replaceAll("\\.", "[.]"));
    assert.equal(sqlRegex.test("www.example.com"), true);
    assert.equal(sqlRegex.test("-bad.example.com"), false);
    assert.equal(sqlRegex.test("bad..example.com"), false);
});

class ReviewPool {
    constructor(status = "pending", { failAudit = false, adminRole = true } = {}) {
        this.initialStatus = status;
        this.status = status;
        this.failAudit = failAudit;
        this.adminRole = adminRole;
        this.grantActive = status === "approved";
        this.events = [];
        this.auditCount = 0;
        this.auditRows = [];
    }

    async connect() {
        const pool = this;
        return {
            async query(sql, values = []) {
                pool.events.push(sql.trim().split(/\s+/).slice(0, 3).join(" "));
                if (sql.includes("SELECT id") && sql.includes("role = 'super_admin'")) {
                    return { rows: pool.adminRole ? [{ id: values[0] }] : [], rowCount: pool.adminRole ? 1 : 0 };
                }
                if (sql.includes("FROM customer_domain_requests") && sql.includes("FOR UPDATE")) {
                    return {
                        rows: [{
                            id: values[0],
                            requesting_user_id: 17,
                            hostname: "site.example.com",
                            requested_scope: "target",
                            status: pool.status
                        }],
                        rowCount: 1
                    };
                }
                if (sql.includes("UPDATE customer_domain_requests")) {
                    pool.status = values[1];
                    return {
                        rows: [{
                            id: values[0],
                            hostname: "site.example.com",
                            requested_scope: "target",
                            status: values[1]
                        }],
                        rowCount: 1
                    };
                }
                if (sql.includes("INSERT INTO customer_domain_grants")) {
                    pool.grantActive = true;
                    return { rows: [], rowCount: 1 };
                }
                if (sql.includes("UPDATE customer_domain_grants")) {
                    const rowCount = pool.grantActive ? 1 : 0;
                    pool.grantActive = false;
                    return { rows: [], rowCount };
                }
                if (sql.includes("INSERT INTO administrator_domain_audit_log")) {
                    if (pool.failAudit) throw new Error("audit log insert failed");
                    pool.auditCount += 1;
                    pool.auditRows.push({
                        administratorUserId: values[0],
                        requestingUserId: values[1],
                        requestId: values[2],
                        action: values[3],
                        hostname: values[4],
                        scope: values[5],
                        previousStatus: values[6],
                        newStatus: values[7],
                        evidence: values[8],
                        remarks: values[9]
                    });
                    return { rows: [], rowCount: 1 };
                }
                if (sql.trim() === "ROLLBACK") {
                    pool.status = pool.initialStatus;
                    pool.grantActive = pool.initialStatus === "approved";
                    pool.auditCount = 0;
                    pool.auditRows = [];
                }
                return { rows: [], rowCount: 1 };
            },
            release(error) {
                pool.releaseError = error;
            }
        };
    }
}

const approvalInput = {
    ownershipVerified: true,
    ownershipEvidence: "Customer DNS ticket IA-128",
    administratorRemarks: "Verified through the documented account contact."
};

test("administrator approval creates an authorization and audit record in one transaction", async () => {
    const pool = new ReviewPool();
    const result = await reviewDomainRequest(pool, {
        requestId: "9",
        administratorId: "2",
        action: "approve",
        input: approvalInput
    });
    assert.equal(result.status, "approved");
    assert.equal(pool.status, "approved");
    assert.equal(pool.grantActive, true);
    assert.equal(pool.auditCount, 1);
    assert.deepEqual(pool.auditRows[0], {
        administratorUserId: "2",
        requestingUserId: 17,
        requestId: "9",
        action: "approve",
        hostname: "site.example.com",
        scope: "target",
        previousStatus: "pending",
        newStatus: "approved",
        evidence: "Customer DNS ticket IA-128",
        remarks: "Verified through the documented account contact."
    });
    assert.ok(pool.events.indexOf("INSERT INTO customer_domain_grants") < pool.events.indexOf("INSERT INTO administrator_domain_audit_log"));
    assert.equal(pool.events.at(-1), "COMMIT");
});

test("approval requires a positive manual ownership or authorization confirmation", async () => {
    const pool = new ReviewPool();
    await assert.rejects(
        reviewDomainRequest(pool, {
            requestId: "9",
            administratorId: "2",
            action: "approve",
            input: { ownershipEvidence: "ticket" }
        }),
        { code: "OWNERSHIP_CONFIRMATION_REQUIRED" }
    );
    assert.equal(pool.events.length, 0);
});

test("administrator rejection is audited and does not create a grant", async () => {
    const pool = new ReviewPool();
    await reviewDomainRequest(pool, {
        requestId: "9",
        administratorId: "2",
        action: "reject",
        input: { administratorRemarks: "Authorization could not be confirmed." }
    });
    assert.equal(pool.status, "rejected");
    assert.equal(pool.grantActive, false);
    assert.equal(pool.auditCount, 1);
    assert.deepEqual(pool.auditRows[0], {
        administratorUserId: "2",
        requestingUserId: 17,
        requestId: "9",
        action: "reject",
        hostname: "site.example.com",
        scope: "target",
        previousStatus: "pending",
        newStatus: "rejected",
        evidence: null,
        remarks: "Authorization could not be confirmed."
    });
    assert.ok(pool.events.includes("INSERT INTO administrator_domain_audit_log"));
});

test("revocation removes an active grant and is audited atomically", async () => {
    const pool = new ReviewPool("approved");
    await reviewDomainRequest(pool, {
        requestId: "9",
        administratorId: "2",
        action: "revoke",
        input: { administratorRemarks: "Customer authorization withdrawn." }
    });
    assert.equal(pool.status, "revoked");
    assert.equal(pool.grantActive, false);
    assert.equal(pool.auditCount, 1);
    assert.deepEqual(pool.auditRows[0], {
        administratorUserId: "2",
        requestingUserId: 17,
        requestId: "9",
        action: "revoke",
        hostname: "site.example.com",
        scope: "target",
        previousStatus: "approved",
        newStatus: "revoked",
        evidence: null,
        remarks: "Customer authorization withdrawn."
    });
});

test("failed audit insertion rolls back the request decision and grant", async () => {
    const pool = new ReviewPool("pending", { failAudit: true });
    await assert.rejects(
        reviewDomainRequest(pool, {
            requestId: "9",
            administratorId: "2",
            action: "approve",
            input: approvalInput
        }),
        /audit log insert failed/
    );
    assert.equal(pool.status, "pending");
    assert.equal(pool.grantActive, false);
    assert.equal(pool.auditCount, 0);
    assert.equal(pool.events.at(-1), "ROLLBACK");
});

test("a demoted account cannot perform decisions even if its session is stale", async () => {
    const pool = new ReviewPool("pending", { adminRole: false });
    await assert.rejects(
        reviewDomainRequest(pool, {
            requestId: "9",
            administratorId: "2",
            action: "reject"
        }),
        { code: "ADMIN_ACCESS_REQUIRED", status: 403 }
    );
    assert.equal(pool.status, "pending");
    assert.equal(pool.events.at(-1), "ROLLBACK");
});

test("review rejects non-pending state transitions", async () => {
    const pool = new ReviewPool("rejected");
    await assert.rejects(
        reviewDomainRequest(pool, {
            requestId: "9",
            administratorId: "2",
            action: "approve",
            input: approvalInput
        }),
        { code: "DOMAIN_REQUEST_STATE_CONFLICT", status: 409 }
    );
    assert.equal(pool.auditCount, 0);
});
