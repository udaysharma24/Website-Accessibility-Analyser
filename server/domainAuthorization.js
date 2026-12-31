import { getSessionIdentity } from "./auditAuthorization.js";
import {
    normalizeHttpUrl,
    parseApprovedHosts,
    ScannerConfigurationError
} from "./urlSecurity.js";

const ACTIVE_REQUEST_CONSTRAINT = "customer_domain_requests_active_unique_idx";

export class DomainAuthorizationError extends Error {
    constructor(code, message, status = 400) {
        super(message);
        this.name = "DomainAuthorizationError";
        this.code = code;
        this.status = status;
    }
}

function normalizedHostname(value) {
    let hosts;
    try {
        hosts = parseApprovedHosts(value);
    } catch (error) {
        if (!(error instanceof ScannerConfigurationError)) {
            throw error;
        }
        throw new DomainAuthorizationError(
            "INVALID_DOMAIN",
            "Enter one exact public hostname without a scheme, port, path, wildcard, or IP address."
        );
    }
    if (hosts.size !== 1) {
        throw new DomainAuthorizationError(
            "INVALID_DOMAIN",
            "Enter one exact public hostname without a scheme, port, path, wildcard, or IP address."
        );
    }
    return [...hosts][0];
}

function freezePolicy(targetHosts, resourceHosts, targetHostname, authorizationType) {
    return Object.freeze({
        targetHosts: Object.freeze([...new Set(targetHosts)]),
        resourceHosts: Object.freeze([...new Set(resourceHosts)]),
        targetHostname,
        authorizationType
    });
}

export async function getScanPolicy(pool, {
    targetUrl,
    userId,
    demoHosts
}) {
    const url = normalizeHttpUrl(targetUrl);
    const targetHostname = normalizedHostname(url.hostname);

    if (demoHosts instanceof Set && demoHosts.has(targetHostname)) {
        const hosts = [...demoHosts];
        return freezePolicy(hosts, hosts, targetHostname, "environment_demo");
    }

    if (typeof userId !== "string" || !/^[1-9]\d*$/.test(userId)) {
        throw new DomainAuthorizationError(
            "DOMAIN_NOT_APPROVED",
            "This website is not approved for your account. Request domain approval before scanning it.",
            403
        );
    }

    const result = await pool.query(
        `SELECT grant_row.hostname, grant_row.scope
         FROM customer_domain_grants AS grant_row
         JOIN customer_domain_requests AS request_row
           ON request_row.id = grant_row.request_id
          AND request_row.status = 'approved'
         JOIN users AS customer
           ON customer.id = grant_row.user_id
          AND customer.verified IS TRUE
         WHERE grant_row.user_id = $1
           AND grant_row.revoked_at IS NULL`,
        [userId]
    );
    const targetGrants = result.rows
        .filter((grant) => grant.scope === "target")
        .map((grant) => grant.hostname);
    const resourceGrants = result.rows
        .filter((grant) => grant.scope === "resource")
        .map((grant) => grant.hostname);
    if (!targetGrants.includes(targetHostname)) {
        const requestStatusResult = await pool.query(
            `SELECT request_row.status, grant_row.id AS grant_id, grant_row.revoked_at
             FROM customer_domain_requests AS request_row
             LEFT JOIN customer_domain_grants AS grant_row
               ON grant_row.request_id = request_row.id
             WHERE request_row.requesting_user_id = $1
               AND request_row.hostname = $2
               AND request_row.requested_scope = 'target'
             ORDER BY request_row.submitted_at DESC, request_row.id DESC
             LIMIT 1`,
            [userId, targetHostname]
        );
        const latestRequest = requestStatusResult?.rows?.[0];
        if (latestRequest?.status === "approved") {
            throw new DomainAuthorizationError(
                "DOMAIN_GRANT_INACTIVE",
                "This domain request is marked approved, but its active scanning permission is missing or inactive. Please contact Team IntelliAccess.",
                403
            );
        }
        if (latestRequest?.status === "revoked") {
            throw new DomainAuthorizationError(
                "DOMAIN_GRANT_REVOKED",
                "Scanning permission for this domain has been revoked. Submit a new domain approval request if you need access again.",
                403
            );
        }
        if (resourceGrants.includes(targetHostname)) {
            throw new DomainAuthorizationError(
                "DOMAIN_NOT_APPROVED",
                "This hostname is approved only as a supporting resource, not as a website to scan. Submit a website-to-scan approval request to audit it.",
                403
            );
        }
        throw new DomainAuthorizationError(
            "DOMAIN_NOT_APPROVED",
            "This website is not approved for your account. Request domain approval before scanning it.",
            403
        );
    }

    return freezePolicy(
        targetGrants,
        [targetHostname, ...resourceGrants],
        targetHostname,
        "customer"
    );
}

export function getAuthenticatedCustomer(req) {
    const identity = getSessionIdentity(req);
    if (identity.kind !== "authenticated") {
        return {
            allowed: false,
            status: 401,
            code: "AUTHENTICATION_REQUIRED",
            message: "Sign in with a verified account to request domain approval."
        };
    }
    if (identity.user.verified !== true) {
        return {
            allowed: false,
            status: 403,
            code: "VERIFIED_ACCOUNT_REQUIRED",
            message: "Verify your account before requesting domain approval."
        };
    }
    return { allowed: true, userId: identity.userId };
}

function normalizeRequestFields(input) {
    const companyName = typeof input?.companyName === "string"
        ? input.companyName.trim()
        : "";
    const justification = typeof input?.justification === "string"
        ? input.justification.trim()
        : "";
    const scope = input?.scope === undefined ? "target" : input.scope;

    if (companyName.length < 2 || companyName.length > 160) {
        throw new DomainAuthorizationError(
            "INVALID_COMPANY_NAME",
            "Company name must be between 2 and 160 characters."
        );
    }
    if (justification.length < 20 || justification.length > 2000) {
        throw new DomainAuthorizationError(
            "INVALID_JUSTIFICATION",
            "Business justification must be between 20 and 2,000 characters."
        );
    }
    if (scope !== "target" && scope !== "resource") {
        throw new DomainAuthorizationError(
            "INVALID_DOMAIN_SCOPE",
            "Choose whether this hostname is a website to scan or a supporting resource."
        );
    }

    return {
        companyName,
        hostname: normalizedHostname(input?.hostname),
        justification,
        scope
    };
}

export async function createDomainRequest(pool, userId, input) {
    const fields = normalizeRequestFields(input);
    try {
        const result = await pool.query(
            `INSERT INTO customer_domain_requests (
                requesting_user_id, company_name, hostname, justification, requested_scope
             )
             VALUES ($1, $2, $3, $4, $5)
             RETURNING id, company_name, hostname, justification, requested_scope,
                       status, submitted_at, reviewed_at, ownership_verification_evidence,
                       administrator_remarks`,
            [userId, fields.companyName, fields.hostname, fields.justification, fields.scope]
        );
        return result.rows[0];
    } catch (error) {
        if (error.code === "23505" && error.constraint === ACTIVE_REQUEST_CONSTRAINT) {
            throw new DomainAuthorizationError(
                "DOMAIN_REQUEST_ALREADY_ACTIVE",
                "An active request already exists for this hostname and approval type.",
                409
            );
        }
        throw error;
    }
}

export async function listCustomerDomainRequests(pool, userId) {
    const result = await pool.query(
        `SELECT request_row.id,
                request_row.company_name,
                request_row.hostname,
                request_row.justification,
                request_row.requested_scope,
                request_row.status,
                request_row.submitted_at,
                request_row.reviewed_at,
                request_row.administrator_remarks,
                (grant_row.id IS NOT NULL AND grant_row.revoked_at IS NULL) AS grant_active,
                grant_row.granted_at AS grant_granted_at,
                grant_row.revoked_at AS grant_revoked_at
         FROM customer_domain_requests AS request_row
         LEFT JOIN customer_domain_grants AS grant_row
           ON grant_row.request_id = request_row.id
         WHERE request_row.requesting_user_id = $1
         ORDER BY request_row.submitted_at DESC
         LIMIT 100`,
        [userId]
    );
    return result.rows;
}

export async function listAdminDomainRequests(pool) {
    const [countsResult, requestsResult] = await Promise.all([
        pool.query(
            `SELECT
                count(*) FILTER (WHERE status = 'pending') AS pending_requests,
                count(*) FILTER (WHERE status = 'approved') AS approved_domains,
                count(*) FILTER (WHERE status = 'rejected') AS rejected_requests,
                count(*) FILTER (WHERE status = 'revoked') AS revoked_domains
             FROM customer_domain_requests`
        ),
        pool.query(
            `SELECT request_row.id, request_row.company_name, request_row.hostname,
                    request_row.justification, request_row.requested_scope, request_row.status,
                    request_row.submitted_at, request_row.reviewed_at,
                    request_row.ownership_verification_evidence,
                    request_row.administrator_remarks,
                    customer.id AS customer_user_id, customer.username AS customer_name,
                    customer.email AS customer_email
             FROM customer_domain_requests AS request_row
             JOIN users AS customer ON customer.id = request_row.requesting_user_id
             ORDER BY request_row.submitted_at DESC
             LIMIT 500`
        )
    ]);
    return {
        counts: countsResult.rows[0] || {
            pending_requests: 0,
            approved_domains: 0,
            rejected_requests: 0,
            revoked_domains: 0
        },
        requests: requestsResult.rows
    };
}

function normalizeReviewFields(action, input) {
    if (!["approve", "reject", "revoke"].includes(action)) {
        throw new DomainAuthorizationError(
            "INVALID_REVIEW_ACTION",
            "Choose approve, reject, or revoke."
        );
    }
    const evidence = typeof input?.ownershipEvidence === "string"
        ? input.ownershipEvidence.trim()
        : "";
    const remarks = typeof input?.administratorRemarks === "string"
        ? input.administratorRemarks.trim()
        : "";
    if (remarks.length > 2000 || evidence.length > 2000) {
        throw new DomainAuthorizationError(
            "REVIEW_TEXT_TOO_LONG",
            "Verification evidence and administrator remarks must each be no more than 2,000 characters."
        );
    }
    if (action === "approve"
        && (input?.ownershipVerified !== true || evidence.length < 5)) {
        throw new DomainAuthorizationError(
            "OWNERSHIP_CONFIRMATION_REQUIRED",
            "Confirm that scanning authorization was manually verified and provide its evidence or reference."
        );
    }
    return { evidence: action === "approve" ? evidence : null, remarks };
}

export async function reviewDomainRequest(pool, {
    requestId,
    administratorId,
    action,
    input = {}
}) {
    if (typeof requestId !== "string" || !/^[1-9]\d*$/.test(requestId)) {
        throw new DomainAuthorizationError(
            "DOMAIN_REQUEST_NOT_FOUND",
            "The domain request is unavailable.",
            404
        );
    }
    const { evidence, remarks } = normalizeReviewFields(action, input);
    const client = await pool.connect();
    let transactionStarted = false;
    let releaseError;
    try {
        await client.query("BEGIN");
        transactionStarted = true;

        const administrator = await client.query(
            `SELECT id
             FROM users
             WHERE id = $1 AND role = 'super_admin' AND verified IS TRUE
             FOR UPDATE`,
            [administratorId]
        );
        if (administrator.rowCount !== 1) {
            throw new DomainAuthorizationError(
                "ADMIN_ACCESS_REQUIRED",
                "Super Admin access is required.",
                403
            );
        }

        const requestResult = await client.query(
            `SELECT id, requesting_user_id, hostname, requested_scope, status
             FROM customer_domain_requests
             WHERE id = $1
             FOR UPDATE`,
            [requestId]
        );
        const request = requestResult.rows[0];
        if (!request) {
            throw new DomainAuthorizationError(
                "DOMAIN_REQUEST_NOT_FOUND",
                "The domain request is unavailable.",
                404
            );
        }
        const requiredStatus = action === "revoke" ? "approved" : "pending";
        if (request.status !== requiredStatus) {
            const transition = action === "approve"
                ? "approved"
                : action === "reject"
                    ? "rejected"
                    : "revoked";
            throw new DomainAuthorizationError(
                "DOMAIN_REQUEST_STATE_CONFLICT",
                `Only ${requiredStatus} requests can be ${transition}.`,
                409
            );
        }

        const newStatus = action === "approve"
            ? "approved"
            : action === "reject"
                ? "rejected"
                : "revoked";
        const updatedResult = await client.query(
            `UPDATE customer_domain_requests
             SET status = $2,
                 reviewed_at = CURRENT_TIMESTAMP,
                 reviewed_by_user_id = $3,
                 ownership_verification_evidence = COALESCE($4, ownership_verification_evidence),
                 administrator_remarks = $5
             WHERE id = $1 AND status = $6
             RETURNING id, hostname, requested_scope, status, reviewed_at,
                       ownership_verification_evidence, administrator_remarks`,
            [requestId, newStatus, administratorId, evidence, remarks, requiredStatus]
        );
        if (updatedResult.rowCount !== 1) {
            throw new DomainAuthorizationError(
                "DOMAIN_REQUEST_STATE_CONFLICT",
                "The domain request changed before the decision could be saved.",
                409
            );
        }

        if (action === "approve") {
            await client.query(
                `INSERT INTO customer_domain_grants (
                    request_id, user_id, hostname, scope, granted_by_user_id
                 )
                 VALUES ($1, $2, $3, $4, $5)`,
                [
                    requestId,
                    request.requesting_user_id,
                    request.hostname,
                    request.requested_scope,
                    administratorId
                ]
            );
        } else if (action === "revoke") {
            const revokedGrant = await client.query(
                `UPDATE customer_domain_grants
                 SET revoked_at = CURRENT_TIMESTAMP, revoked_by_user_id = $2
                 WHERE request_id = $1 AND revoked_at IS NULL`,
                [requestId, administratorId]
            );
            if (revokedGrant.rowCount !== 1) {
                throw new Error("The approved request has no active authorization grant.");
            }
        }

        await client.query(
            `INSERT INTO administrator_domain_audit_log (
                administrator_user_id, requesting_user_id, request_id, action,
                hostname, scope, previous_status, new_status,
                ownership_verification_evidence, administrator_remarks
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [
                administratorId,
                request.requesting_user_id,
                requestId,
                action,
                request.hostname,
                request.requested_scope,
                request.status,
                newStatus,
                evidence,
                remarks || null
            ]
        );

        await client.query("COMMIT");
        transactionStarted = false;
        return updatedResult.rows[0];
    } catch (error) {
        if (transactionStarted) {
            try {
                await client.query("ROLLBACK");
            } catch (rollbackError) {
                releaseError = rollbackError;
                throw new AggregateError(
                    [error, rollbackError],
                    "The domain decision failed and its transaction could not be rolled back."
                );
            }
        }
        throw error;
    } finally {
        client.release(releaseError);
    }
}
