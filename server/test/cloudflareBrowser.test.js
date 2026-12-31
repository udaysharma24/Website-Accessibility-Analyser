import assert from "node:assert/strict";
import { test } from "node:test";
import accessibilityTest from "../accessibilityTest.js";
import {
    buildCloudflareGuardrails,
    CloudflareBrowserError,
    createCloudflareBrowserSession,
    deleteCloudflareBrowserSession,
    encodeGuardrailsHeader,
    getCloudflareBrowserConfig,
    MAX_CLOUDFLARE_ALLOWED_DOMAINS,
    resolveScannerProvider
} from "../cloudflareBrowser.js";
import { ScannerConfigurationError } from "../urlSecurity.js";

const validAccountId = "0123456789abcdef0123456789abcdef";
const validToken = "cf_test_token_1234567890abcdef";
const validSessionId = "1909cef7-23e8-4394-bc31-27404bf4348f";
const validWsUrl = `wss://api.cloudflare.com/client/v4/accounts/${validAccountId}/browser-run/devtools/browser/${validSessionId}`;

test("resolveScannerProvider defaults to local and fails closed on unknown values", () => {
    assert.equal(resolveScannerProvider({}), "local");
    assert.equal(resolveScannerProvider({ SCANNER_PROVIDER: "local" }), "local");
    assert.equal(resolveScannerProvider({ SCANNER_PROVIDER: " CLOUDFLARE " }), "cloudflare");
    assert.throws(
        () => resolveScannerProvider({ SCANNER_PROVIDER: "insecure-fallback" }),
        ScannerConfigurationError
    );
});

test("getCloudflareBrowserConfig validates credentials and keeps customer domains disabled by default", () => {
    const config = getCloudflareBrowserConfig({
        CLOUDFLARE_ACCOUNT_ID: validAccountId,
        CLOUDFLARE_API_TOKEN: validToken
    });
    assert.equal(config.accountId, validAccountId);
    assert.equal(config.apiToken, validToken);
    assert.equal(config.allowCustomerDomains, false);
    assert.equal(Object.isFrozen(config), true);

    assert.equal(
        getCloudflareBrowserConfig({
            CLOUDFLARE_ACCOUNT_ID: validAccountId,
            CLOUDFLARE_API_TOKEN: validToken,
            CLOUDFLARE_ALLOW_CUSTOMER_DOMAINS: "true"
        }).allowCustomerDomains,
        true
    );

    assert.throws(
        () => getCloudflareBrowserConfig({
            CLOUDFLARE_ACCOUNT_ID: "short",
            CLOUDFLARE_API_TOKEN: validToken
        }),
        ScannerConfigurationError
    );
    assert.throws(
        () => getCloudflareBrowserConfig({
            CLOUDFLARE_ACCOUNT_ID: validAccountId,
            CLOUDFLARE_API_TOKEN: "short"
        }),
        ScannerConfigurationError
    );
});

test("buildCloudflareGuardrails enforces exact public hostnames and provider 50-domain limit", () => {
    const guardrails = buildCloudflareGuardrails(new Set(["Example.com.", "www.example.com", "example.com"]));
    assert.deepEqual(guardrails, { allowedDomains: ["example.com", "www.example.com"] });

    const encoded = encodeGuardrailsHeader(guardrails);
    assert.deepEqual(JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")), guardrails);

    for (const invalidHosts of [
        [],
        ["*.example.com"],
        ["https://example.com"],
        ["example.com:443"],
        ["example.com/path"],
        ["127.0.0.1"],
        ["8.8.8.8"],
        ["localhost"],
        Array.from({ length: MAX_CLOUDFLARE_ALLOWED_DOMAINS + 1 }, (_, i) => `host-${i}.example.com`)
    ]) {
        assert.throws(
            () => buildCloudflareGuardrails(invalidHosts),
            { code: "SCANNER_GUARDRAILS_REJECTED", status: 503 }
        );
    }
});

test("createCloudflareBrowserSession uses official POST endpoint, fixed guardrails, and validates WSS URL", async () => {
    const config = getCloudflareBrowserConfig({
        CLOUDFLARE_ACCOUNT_ID: validAccountId,
        CLOUDFLARE_API_TOKEN: validToken
    });
    let captured;
    const session = await createCloudflareBrowserSession({
        config,
        allowedHosts: new Set(["example.com"]),
        keepAliveMs: 90000,
        fetchImpl: async (url, options) => {
            captured = { url, options };
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    sessionId: validSessionId,
                    webSocketDebuggerUrl: validWsUrl
                })
            };
        }
    });

    assert.equal(
        captured.url,
        `https://api.cloudflare.com/client/v4/accounts/${validAccountId}/browser-run/devtools/browser?keep_alive=90000`
    );
    assert.equal(captured.options.method, "POST");
    assert.equal(captured.options.headers.Authorization, `Bearer ${validToken}`);
    assert.deepEqual(
        JSON.parse(Buffer.from(captured.options.headers["cf-brapi-guardrails"], "base64url").toString("utf8")),
        { allowedDomains: ["example.com"] }
    );
    assert.deepEqual(JSON.parse(captured.options.body), {
        guardrails: { allowedDomains: ["example.com"] }
    });
    assert.equal(session.sessionId, validSessionId);
    assert.equal(session.webSocketDebuggerUrl, validWsUrl);

    // Cloudflare's live POST /browser-run/ endpoint currently returns the
    // legacy /browser-rendering/ namespace in webSocketDebuggerUrl.
    const legacyNamespaceWsUrl = `wss://api.cloudflare.com/client/v4/accounts/${validAccountId}/browser-rendering/devtools/browser/${validSessionId}`;
    const legacySession = await createCloudflareBrowserSession({
        config,
        allowedHosts: new Set(["example.com"]),
        fetchImpl: async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                sessionId: validSessionId,
                webSocketDebuggerUrl: legacyNamespaceWsUrl
            })
        })
    });
    assert.equal(legacySession.webSocketDebuggerUrl, legacyNamespaceWsUrl);
});

test("createCloudflareBrowserSession handles 429, 400 guardrails rejection, 401/500, and untrusted WSS URLs safely", async () => {
    const config = getCloudflareBrowserConfig({
        CLOUDFLARE_ACCOUNT_ID: validAccountId,
        CLOUDFLARE_API_TOKEN: validToken
    });

    // 429 -> SCAN_BUSY with Retry-After
    await assert.rejects(
        createCloudflareBrowserSession({
            config,
            allowedHosts: new Set(["example.com"]),
            fetchImpl: async () => ({
                ok: false,
                status: 429,
                headers: new Headers({ "Retry-After": "25" })
            })
        }),
        (error) => {
            assert.equal(error instanceof CloudflareBrowserError, true);
            assert.equal(error.code, "SCAN_BUSY");
            assert.equal(error.status, 429);
            assert.equal(error.retryAfterSeconds, 25);
            assert.equal(error.isInfrastructureFailure, true);
            return true;
        }
    );

    // 400 -> SCANNER_GUARDRAILS_REJECTED (fails closed, never retries without guardrails)
    let calls = 0;
    await assert.rejects(
        createCloudflareBrowserSession({
            config,
            allowedHosts: new Set(["example.com"]),
            fetchImpl: async () => {
                calls += 1;
                return { ok: false, status: 400 };
            }
        }),
        { code: "SCANNER_GUARDRAILS_REJECTED", status: 503 }
    );
    assert.equal(calls, 1);

    // 401 -> BROWSER_INIT_FAILED without leaking token
    await assert.rejects(
        createCloudflareBrowserSession({
            config,
            allowedHosts: new Set(["example.com"]),
            fetchImpl: async () => ({ ok: false, status: 401 })
        }),
        (error) => {
            assert.equal(error.code, "BROWSER_INIT_FAILED");
            assert.equal(error.status, 503);
            assert.equal(error.message.includes(validToken), false);
            return true;
        }
    );

    // Unexpected WSS host -> aborts and deletes leaked session
    let deleteCalled = false;
    await assert.rejects(
        createCloudflareBrowserSession({
            config,
            allowedHosts: new Set(["example.com"]),
            fetchImpl: async (_url, options) => {
                if (options.method === "DELETE") {
                    deleteCalled = true;
                    return { ok: true, status: 200 };
                }
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        sessionId: validSessionId,
                        webSocketDebuggerUrl: `wss://attacker.example/devtools/browser/${validSessionId}`
                    })
                };
            }
        }),
        { code: "BROWSER_INIT_FAILED", status: 503 }
    );
    assert.equal(deleteCalled, true);
});

test("deleteCloudflareBrowserSession sends DELETE to the official endpoint and swallows failures safely", async () => {
    const config = getCloudflareBrowserConfig({
        CLOUDFLARE_ACCOUNT_ID: validAccountId,
        CLOUDFLARE_API_TOKEN: validToken
    });
    let captured;
    const ok = await deleteCloudflareBrowserSession({
        config,
        sessionId: validSessionId,
        fetchImpl: async (url, options) => {
            captured = { url, options };
            return { ok: true, status: 200 };
        }
    });
    assert.equal(ok, true);
    assert.equal(
        captured.url,
        `https://api.cloudflare.com/client/v4/accounts/${validAccountId}/browser-run/devtools/browser/${validSessionId}`
    );
    assert.equal(captured.options.method, "DELETE");
    assert.equal(captured.options.headers.Authorization, `Bearer ${validToken}`);

    const failed = await deleteCloudflareBrowserSession({
        config,
        sessionId: validSessionId,
        fetchImpl: async () => { throw new Error("network down"); }
    });
    assert.equal(failed, false);
});

test("accessibilityTest with provider=cloudflare enforces guardrails, request interception, WS block, and DELETE cleanup on success and failure", async () => {
    const config = getCloudflareBrowserConfig({
        CLOUDFLARE_ACCOUNT_ID: validAccountId,
        CLOUDFLARE_API_TOKEN: validToken
    });

    const events = [];
    const mockPage = {
        setDefaultTimeout: () => {},
        setDefaultNavigationTimeout: () => {},
        setBypassServiceWorker: async () => events.push("bypassSW"),
        setRequestInterception: async (enabled) => events.push(`intercept:${enabled}`),
        on: (name) => events.push(`on:${name}`),
        evaluateOnNewDocument: async () => events.push("blockOpen"),
        createCDPSession: async () => ({
            send: async (method, params) => {
                if (method === "Network.setBlockedURLs") {
                    events.push(`blockWS:${params.urls.join(",")}`);
                }
            }
        }),
        goto: async () => events.push("goto"),
        evaluate: async (fn) => {
            if (fn.length === 3) {
                return []; // link discovery
            }
            if (fn.length === 1) {
                return undefined; // axe injection
            }
            return {
                violations: [{
                    id: "page-has-heading-one",
                    impact: "moderate",
                    description: "Page should contain a level-one heading",
                    help: "Add an h1",
                    helpUrl: "https://dequeuniversity.com/rules/axe/4.10/page-has-heading-one",
                    nodes: [{ target: ["html"], html: "<html>", failureSummary: "Fix h1" }]
                }]
            };
        }
    };

    const report = await accessibilityTest("https://example.com/", {
        scanPolicy: {
            targetHosts: ["example.com"],
            resourceHosts: ["example.com", "cdn.example.net"]
        },
        provider: "cloudflare",
        cloudflareConfig: config,
        pinnedFetchEnabled: false,
        createSession: async ({ allowedHosts }) => {
            events.push(`create:${[...allowedHosts].sort().join(",")}`);
            return { sessionId: validSessionId, webSocketDebuggerUrl: validWsUrl };
        },
        connect: async ({ browserWSEndpoint, headers }) => {
            events.push(`connect:${browserWSEndpoint === validWsUrl}:${headers.Authorization === `Bearer ${validToken}`}`);
            return {
                newPage: async () => mockPage,
                close: async () => events.push("browser.close")
            };
        },
        deleteSession: async ({ sessionId }) => {
            events.push(`delete:${sessionId}`);
            return true;
        }
    });

    assert.equal(report.length, 1);
    assert.equal(report[0].violations[0].id, "page-has-heading-one");
    assert.ok(events.includes("create:cdn.example.net,example.com"));
    assert.ok(events.includes("connect:true:true"));
    assert.ok(events.includes("intercept:true"));
    assert.ok(events.includes("blockWS:ws://*,wss://*"));
    assert.ok(events.includes("browser.close"));
    assert.ok(events.includes(`delete:${validSessionId}`));

    // Verify cleanup also executes on scan failure / timeout
    const failureEvents = [];
    await assert.rejects(
        accessibilityTest("https://example.com/", {
            approvedHosts: new Set(["example.com"]),
            provider: "cloudflare",
            cloudflareConfig: config,
            pinnedFetchEnabled: false,
            createSession: async () => ({ sessionId: validSessionId, webSocketDebuggerUrl: validWsUrl }),
            connect: async () => ({
                newPage: async () => ({
                    ...mockPage,
                    goto: async () => { throw new Error("Navigation timeout"); }
                }),
                close: async () => failureEvents.push("browser.close")
            }),
            deleteSession: async ({ sessionId }) => {
                failureEvents.push(`delete:${sessionId}`);
                return true;
            }
        }),
        /Navigation timeout/
    );
    assert.deepEqual(failureEvents, ["browser.close", `delete:${validSessionId}`]);
});
