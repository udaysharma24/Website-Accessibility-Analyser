import {
    isSafeRedirectHostname,
    ScannerConfigurationError
} from "./urlSecurity.js";

export const CLOUDFLARE_API_ORIGIN = "https://api.cloudflare.com";
export const MAX_CLOUDFLARE_ALLOWED_DOMAINS = 50;
export const CLOUDFLARE_DEFAULT_RETRY_AFTER_SECONDS = 20;
export const CLOUDFLARE_DEFAULT_KEEP_ALIVE_MS = 90000;

export class CloudflareBrowserError extends Error {
    constructor(
        code,
        message,
        status = 503,
        { retryAfterSeconds = null, isInfrastructureFailure = true, cause = null } = {}
    ) {
        super(message, cause ? { cause } : undefined);
        this.name = "CloudflareBrowserError";
        this.code = code;
        this.status = status;
        this.retryAfterSeconds = retryAfterSeconds;
        this.isInfrastructureFailure = isInfrastructureFailure;
    }
}

export function resolveScannerProvider(env = process.env) {
    const raw = typeof env?.SCANNER_PROVIDER === "string"
        ? env.SCANNER_PROVIDER.trim().toLowerCase()
        : "";
    if (!raw || raw === "local") {
        return "local";
    }
    if (raw === "cloudflare") {
        return "cloudflare";
    }
    throw new ScannerConfigurationError(
        `Unsupported SCANNER_PROVIDER "${raw}". Supported values are "local" and "cloudflare".`
    );
}

export function getCloudflareBrowserConfig(env = process.env) {
    const accountId = typeof env?.CLOUDFLARE_ACCOUNT_ID === "string"
        ? env.CLOUDFLARE_ACCOUNT_ID.trim()
        : "";
    const apiToken = typeof env?.CLOUDFLARE_API_TOKEN === "string"
        ? env.CLOUDFLARE_API_TOKEN.trim()
        : "";
    if (!/^[a-f0-9]{32}$/i.test(accountId)) {
        throw new ScannerConfigurationError(
            "CLOUDFLARE_ACCOUNT_ID must be a 32-character hexadecimal Cloudflare account ID."
        );
    }
    if (!apiToken || apiToken.length < 16 || /\s/.test(apiToken)) {
        throw new ScannerConfigurationError(
            "CLOUDFLARE_API_TOKEN must be configured with a valid least-privilege Browser Run API token."
        );
    }
    const allowCustomerDomains = typeof env?.CLOUDFLARE_ALLOW_CUSTOMER_DOMAINS === "string"
        && env.CLOUDFLARE_ALLOW_CUSTOMER_DOMAINS.trim().toLowerCase() === "true";

    return Object.freeze({
        accountId,
        apiToken,
        allowCustomerDomains
    });
}

export function buildCloudflareGuardrails(allowedHosts) {
    const rawList = allowedHosts instanceof Set
        ? [...allowedHosts]
        : Array.isArray(allowedHosts)
            ? allowedHosts
            : [];
    const normalized = new Set();

    for (const entry of rawList) {
        if (typeof entry !== "string") {
            throw new CloudflareBrowserError(
                "SCANNER_GUARDRAILS_REJECTED",
                "Scanner hostname guardrails contained an invalid entry.",
                503
            );
        }
        const host = entry.trim().toLowerCase().replace(/\.+$/, "");
        if (!host
            || host.includes("*")
            || /[\/?#@:]/.test(host)
            || !isSafeRedirectHostname(host)) {
            throw new CloudflareBrowserError(
                "SCANNER_GUARDRAILS_REJECTED",
                "Scanner hostname guardrails require plain exact public DNS hostnames without wildcards, ports, paths, or IP addresses.",
                503
            );
        }
        normalized.add(host);
    }

    if (normalized.size === 0) {
        throw new CloudflareBrowserError(
            "SCANNER_GUARDRAILS_REJECTED",
            "Refusing to start a remote browser session without explicit hostname guardrails.",
            503
        );
    }
    if (normalized.size > MAX_CLOUDFLARE_ALLOWED_DOMAINS) {
        throw new CloudflareBrowserError(
            "SCANNER_GUARDRAILS_REJECTED",
            `The authorized host list exceeds Cloudflare Browser Run's ${MAX_CLOUDFLARE_ALLOWED_DOMAINS}-domain guardrail limit.`,
            503
        );
    }

    return {
        allowedDomains: [...normalized].sort()
    };
}

export function encodeGuardrailsHeader(guardrails) {
    return Buffer.from(JSON.stringify(guardrails), "utf8").toString("base64url");
}

function parseRetryAfterSeconds(headerValue, fallback = CLOUDFLARE_DEFAULT_RETRY_AFTER_SECONDS) {
    const numeric = Number(headerValue);
    if (Number.isFinite(numeric) && numeric >= 1 && numeric <= 3600) {
        return Math.ceil(numeric);
    }
    return fallback;
}

function validateReturnedWebSocketUrl(rawUrl, accountId, sessionId) {
    if (typeof rawUrl !== "string" || !rawUrl) {
        return false;
    }
    let parsed;
    try {
        parsed = new URL(rawUrl);
    } catch {
        return false;
    }
    const allowedPrefixes = [
        `/client/v4/accounts/${accountId}/browser-run/devtools/browser/${sessionId}`,
        `/client/v4/accounts/${accountId}/browser-rendering/devtools/browser/${sessionId}`
    ];
    return parsed.protocol === "wss:"
        && parsed.host === "api.cloudflare.com"
        && parsed.username === ""
        && parsed.password === ""
        && allowedPrefixes.includes(parsed.pathname);
}

function sessionEndpoint(accountId, sessionId = null, keepAliveMs = null) {
    const base = `${CLOUDFLARE_API_ORIGIN}/client/v4/accounts/${accountId}/browser-run/devtools/browser`;
    const url = new URL(sessionId ? `${base}/${encodeURIComponent(sessionId)}` : base);
    if (keepAliveMs !== null && Number.isFinite(keepAliveMs) && keepAliveMs >= 1000) {
        url.searchParams.set("keep_alive", String(Math.ceil(keepAliveMs)));
    }
    return url.toString();
}

export async function createCloudflareBrowserSession({
    config,
    allowedHosts,
    keepAliveMs = CLOUDFLARE_DEFAULT_KEEP_ALIVE_MS,
    timeoutMs = 20000,
    fetchImpl = fetch
} = {}) {
    if (!config?.accountId || !config?.apiToken) {
        throw new ScannerConfigurationError(
            "Cloudflare Browser Run credentials are not configured."
        );
    }
    const guardrails = buildCloudflareGuardrails(allowedHosts);
    const endpoint = sessionEndpoint(config.accountId, null, keepAliveMs);

    let response;
    try {
        response = await fetchImpl(endpoint, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${config.apiToken}`,
                "Content-Type": "application/json",
                "cf-brapi-guardrails": encodeGuardrailsHeader(guardrails)
            },
            body: JSON.stringify({ guardrails }),
            signal: AbortSignal.timeout(timeoutMs)
        });
    } catch (error) {
        throw new CloudflareBrowserError(
            "BROWSER_INIT_FAILED",
            "The remote accessibility scanning engine could not be reached right now. This is an IntelliAccess service issue, not a problem with your website.",
            503,
            { cause: error }
        );
    }

    if (response.status === 429) {
        const retryAfterSeconds = parseRetryAfterSeconds(
            response.headers?.get?.("Retry-After"),
            CLOUDFLARE_DEFAULT_RETRY_AFTER_SECONDS
        );
        throw new CloudflareBrowserError(
            "SCAN_BUSY",
            "The accessibility scanning engine is momentarily at capacity. Please retry shortly.",
            429,
            { retryAfterSeconds }
        );
    }
    if (response.status === 400) {
        console.error(
            "[IntelliAccess] Cloudflare Browser Run rejected session creation or guardrails (HTTP 400); refusing to proceed without guardrails."
        );
        throw new CloudflareBrowserError(
            "SCANNER_GUARDRAILS_REJECTED",
            "The remote scanning engine rejected the requested hostname security policy. Scanning was aborted safely.",
            503
        );
    }
    if (!response.ok) {
        console.error(
            `[IntelliAccess] Cloudflare Browser Run session creation failed (HTTP ${response.status}).`
        );
        throw new CloudflareBrowserError(
            "BROWSER_INIT_FAILED",
            "The accessibility scanning engine could not be started right now. This is an IntelliAccess service issue, not a problem with your website.",
            503
        );
    }

    let payload;
    try {
        payload = await response.json();
    } catch {
        throw new CloudflareBrowserError(
            "BROWSER_INIT_FAILED",
            "The remote scanning engine returned an invalid session response.",
            503
        );
    }

    const sessionId = typeof payload?.sessionId === "string"
        ? payload.sessionId.trim()
        : "";
    const webSocketDebuggerUrl = typeof payload?.webSocketDebuggerUrl === "string"
        ? payload.webSocketDebuggerUrl.trim()
        : "";
    if (!/^[a-z0-9-]{8,128}$/i.test(sessionId)
        || !validateReturnedWebSocketUrl(webSocketDebuggerUrl, config.accountId, sessionId)) {
        console.error(
            "[IntelliAccess] Cloudflare Browser Run returned an unexpected session ID or WebSocket endpoint; session aborted."
        );
        if (/^[a-z0-9-]{8,128}$/i.test(sessionId)) {
            await deleteCloudflareBrowserSession({ config, sessionId, fetchImpl });
        }
        throw new CloudflareBrowserError(
            "BROWSER_INIT_FAILED",
            "The remote scanning engine returned an unexpected connection endpoint.",
            503
        );
    }

    return Object.freeze({
        sessionId,
        webSocketDebuggerUrl,
        guardrails
    });
}

export async function deleteCloudflareBrowserSession({
    config,
    sessionId,
    timeoutMs = 10000,
    fetchImpl = fetch
} = {}) {
    if (!config?.accountId
        || !config?.apiToken
        || typeof sessionId !== "string"
        || !/^[a-z0-9-]{8,128}$/i.test(sessionId)) {
        return false;
    }
    const endpoint = sessionEndpoint(config.accountId, sessionId);
    try {
        const response = await fetchImpl(endpoint, {
            method: "DELETE",
            headers: {
                Authorization: `Bearer ${config.apiToken}`
            },
            signal: AbortSignal.timeout(timeoutMs)
        });
        if (!response.ok && response.status !== 404) {
            console.warn(
                `[IntelliAccess] Cloudflare Browser Run session cleanup returned HTTP ${response.status}.`
            );
            return false;
        }
        return true;
    } catch {
        console.warn(
            "[IntelliAccess] Cloudflare Browser Run session cleanup request did not complete; session will expire automatically."
        );
        return false;
    }
}
