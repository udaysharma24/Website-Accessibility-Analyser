import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import zlib from "node:zlib";
import { test } from "node:test";
import accessibilityTest from "../accessibilityTest.js";
import {
    attachPinnedFetchToPage,
    buildForwardRequestHeaders,
    buildFulfillResponseHeaders,
    DEFAULT_MAX_RESPONSE_BYTES,
    DEFAULT_MAX_SCAN_BYTES,
    getPinnedFetchLimits,
    pinnedFetchResource,
    ScanResourceLimitError,
    shouldEnableCloudflarePinnedFetch
} from "../cdpPinnedFetch.js";

function createMockTransport({
    statusCode = 200,
    rawHeaders = ["Content-Type", "text/html; charset=utf-8"],
    headers = { "content-type": "text/html; charset=utf-8" },
    body = Buffer.from("<html><body>ok</body></html>"),
    remoteAddress = "93.184.216.34",
    onRequest = null
} = {}) {
    class MockAgent {
        destroy() {}
    }
    return {
        Agent: MockAgent,
        request(options, callback) {
            onRequest?.(options);
            const req = new EventEmitter();
            req.write = () => {};
            req.destroy = (err) => {
                if (err) {
                    setImmediate(() => req.emit("error", err));
                }
            };
            req.end = () => {
                const socket = new EventEmitter();
                socket.connecting = false;
                socket.remoteAddress = remoteAddress;
                req.emit("socket", socket);
                if (req.listenerCount("error") > 0 && req._destroyedByTest) {
                    return;
                }
                setImmediate(() => {
                    const res = new EventEmitter();
                    res.statusCode = statusCode;
                    res.rawHeaders = rawHeaders;
                    res.headers = headers;
                    res.destroyed = false;
                    res.destroy = () => { res.destroyed = true; };
                    res.resume = () => {};
                    res.pipe = (dest) => {
                        setImmediate(() => {
                            if (!res.destroyed) {
                                dest.end(body);
                            }
                        });
                        return dest;
                    };
                    callback(res);
                    if (body.length > 0) {
                        setImmediate(() => {
                            if (!res.destroyed && !headers["content-encoding"]) {
                                res.emit("data", body);
                                res.emit("end");
                            } else if (!res.destroyed) {
                                res.emit("data", body);
                                res.emit("end");
                            }
                        });
                    } else {
                        setImmediate(() => {
                            if (!res.destroyed) res.emit("end");
                        });
                    }
                });
            };
            return req;
        }
    };
}

test("pinned fetch defaults and header sanitization strip backend credentials and preserve cookies/CORS", () => {
    assert.equal(shouldEnableCloudflarePinnedFetch({}), true);
    assert.equal(shouldEnableCloudflarePinnedFetch({ CLOUDFLARE_PINNED_FETCH: "true" }), true);
    assert.equal(shouldEnableCloudflarePinnedFetch({ CLOUDFLARE_PINNED_FETCH: "false" }), false);

    const limits = getPinnedFetchLimits({});
    assert.equal(limits.maxResponseBytes, DEFAULT_MAX_RESPONSE_BYTES);
    assert.equal(limits.maxScanBytes, DEFAULT_MAX_SCAN_BYTES);

    const forwarded = buildForwardRequestHeaders({
        Host: "evil.example",
        "X-IntelliAccess-Proxy-Secret": "super-secret",
        "CF-Brapi-Guardrails": "spoofed",
        "X-Forwarded-For": "1.2.3.4",
        "Accept-Encoding": "identity",
        "Content-Length": "999",
        "User-Agent": "Mozilla/5.0",
        "Bad-Header": "foo\r\nInjected: bar"
    }, "example.com");
    assert.equal(forwarded.Host, "example.com");
    assert.equal(forwarded["X-IntelliAccess-Proxy-Secret"], undefined);
    assert.equal(forwarded["CF-Brapi-Guardrails"], undefined);
    assert.equal(forwarded["X-Forwarded-For"], undefined);
    assert.equal(forwarded["Bad-Header"], undefined);
    assert.equal(forwarded["User-Agent"], "Mozilla/5.0");
    assert.equal(forwarded["Accept-Encoding"], "gzip, deflate, br");
    assert.equal(forwarded.Connection, "close");

    const responseHeaders = buildFulfillResponseHeaders([
        "Content-Encoding", "gzip",
        "Content-Length", "123",
        "Alt-Svc", "h3=\":443\"",
        "Set-Cookie", "a=1; Path=/",
        "Set-Cookie", "b=2; Path=/; HttpOnly",
        "Access-Control-Allow-Origin", "https://example.com"
    ]);
    assert.deepEqual(responseHeaders, [
        { name: "Set-Cookie", value: "a=1; Path=/" },
        { name: "Set-Cookie", value: "b=2; Path=/; HttpOnly" },
        { name: "Access-Control-Allow-Origin", value: "https://example.com" }
    ]);
});

test("pinnedFetchResource enforces DNS rebinding block, socket IP check, and strict TLS options", async () => {
    const hosts = new Set(["example.com"]);
    let capturedTlsOptions = null;

    // Valid HTTPS fetch verifies strict TLS + SNI + pinned socket IP
    const ok = await pinnedFetchResource({
        url: "https://example.com/",
        approvedHosts: hosts,
        resolver: async () => [{ address: "93.184.216.34", family: 4 }],
        transportOverride: createMockTransport({
            onRequest: (opts) => { capturedTlsOptions = opts; }
        })
    });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.pinnedAddress, "93.184.216.34");
    assert.equal(capturedTlsOptions.rejectUnauthorized, true);
    assert.equal(capturedTlsOptions.servername, "example.com");

    // DNS rebinding: first call public, second call flips to private metadata IP -> blocked!
    let calls = 0;
    const flippingResolver = async () => {
        calls += 1;
        return calls === 1
            ? [{ address: "93.184.216.34", family: 4 }]
            : [{ address: "169.254.169.254", family: 4 }];
    };
    const first = await pinnedFetchResource({
        url: "https://example.com/",
        approvedHosts: hosts,
        resolver: flippingResolver,
        transportOverride: createMockTransport()
    });
    assert.equal(first.statusCode, 200);
    await assert.rejects(
        pinnedFetchResource({
            url: "https://example.com/",
            approvedHosts: hosts,
            resolver: flippingResolver,
            transportOverride: createMockTransport()
        }),
        { code: "NON_PUBLIC_DESTINATION" }
    );

    // Socket remoteAddress mismatch -> immediately rejected!
    await assert.rejects(
        pinnedFetchResource({
            url: "https://example.com/",
            approvedHosts: hosts,
            resolver: async () => [{ address: "93.184.216.34", family: 4 }],
            transportOverride: createMockTransport({ remoteAddress: "127.0.0.1" })
        }),
        { code: "NON_PUBLIC_DESTINATION" }
    );

    // Unsupported method -> 405
    await assert.rejects(
        pinnedFetchResource({
            url: "https://example.com/",
            method: "CONNECT",
            approvedHosts: hosts,
            resolver: async () => [{ address: "93.184.216.34", family: 4 }]
        }),
        { code: "UNSUPPORTED_REQUEST_METHOD", status: 405 }
    );
});

test("pinnedFetchResource decompresses gzip and aborts decompression bombs past maxResponseBytes", async () => {
    const hosts = new Set(["example.com"]);
    const smallGzip = zlib.gzipSync(Buffer.from("<html><body>gzip-ok</body></html>"));
    const res = await pinnedFetchResource({
        url: "https://example.com/",
        approvedHosts: hosts,
        resolver: async () => [{ address: "93.184.216.34", family: 4 }],
        transportOverride: createMockTransport({
            headers: { "content-type": "text/html", "content-encoding": "gzip" },
            rawHeaders: ["Content-Type", "text/html", "Content-Encoding", "gzip"],
            body: smallGzip
        })
    });
    assert.equal(res.body.toString("utf8"), "<html><body>gzip-ok</body></html>");

    // Gzip bomb: tiny compressed payload expanding far beyond maxResponseBytes
    const bombPayload = zlib.gzipSync(Buffer.alloc(200 * 1024, "A"));
    assert.ok(bombPayload.length < 4096);
    await assert.rejects(
        pinnedFetchResource({
            url: "https://example.com/",
            approvedHosts: hosts,
            maxResponseBytes: 64 * 1024,
            resolver: async () => [{ address: "93.184.216.34", family: 4 }],
            transportOverride: createMockTransport({
                headers: { "content-type": "text/html", "content-encoding": "gzip" },
                rawHeaders: ["Content-Type", "text/html", "Content-Encoding", "gzip"],
                body: bombPayload
            })
        }),
        ScanResourceLimitError
    );
});

test("pinnedFetchResource preserves 302 redirects raw so Chromium re-validates destination", async () => {
    const res = await pinnedFetchResource({
        url: "https://example.com/",
        approvedHosts: new Set(["example.com"]),
        resolver: async () => [{ address: "93.184.216.34", family: 4 }],
        transportOverride: createMockTransport({
            statusCode: 302,
            headers: { location: "https://www.example.com/" },
            rawHeaders: ["Location", "https://www.example.com/"],
            body: Buffer.alloc(0)
        })
    });
    assert.equal(res.statusCode, 302);
    assert.equal(res.location, "https://www.example.com/");
    assert.equal(res.body.length, 0);
});

test("attachPinnedFetchToPage enforces target/resource separation, WS block, child-target auto-attach, and byte limits", async () => {
    const commands = [];
    const session = new EventEmitter();
    session.send = async (method, params) => {
        commands.push({ method, params });
        if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "MAIN" } } };
        }
        return {};
    };
    session.detach = async () => { commands.push({ method: "detach" }); };

    const childSession = new EventEmitter();
    const childCommands = [];
    childSession.send = async (method, params) => {
        childCommands.push({ method, params });
        return {};
    };
    childSession.detach = async () => {};
    session.connection = () => ({
        session: (id) => (id === "CHILD_1" ? childSession : null)
    });

    const page = {
        createCDPSession: async () => session,
        evaluateOnNewDocument: async () => {},
        browser: () => ({})
    };

    const controller = await attachPinnedFetchToPage(page, {
        targetHosts: new Set(["site.example.com"]),
        resourceHosts: new Set(["site.example.com", "cdn.example.net"]),
        limits: {
            maxResponseBytes: 1024,
            maxScanBytes: 1500,
            maxConcurrentFetches: 2,
            timeoutMs: 5000
        },
        fetcher: async ({ url }) => ({
            statusCode: 200,
            responseHeaders: [{ name: "Content-Type", value: "text/plain" }],
            body: Buffer.from(url.includes("huge") ? "x".repeat(900) : "ok"),
            location: null
        })
    });

    assert.ok(commands.some((c) => c.method === "Network.setBlockedURLs"));
    assert.ok(commands.some((c) => c.method === "Fetch.enable"));
    assert.ok(commands.some((c) => c.method === "Target.setAutoAttach" && c.params.waitForDebuggerOnStart === true));

    // Data URL continues untouched
    session.emit("Fetch.requestPaused", {
        requestId: "r-data",
        resourceType: "Image",
        frameId: "MAIN",
        request: { url: "data:image/png;base64,AA==", method: "GET", headers: {} }
    });
    // WebSocket blocked
    session.emit("Fetch.requestPaused", {
        requestId: "r-ws",
        resourceType: "WebSocket",
        frameId: "MAIN",
        request: { url: "wss://site.example.com/socket", method: "GET", headers: {} }
    });
    // Unauthorized redirect on main frame recorded
    session.emit("Fetch.requestPaused", {
        requestId: "r-redir",
        resourceType: "Document",
        frameId: "MAIN",
        request: { url: "https://www.site.example.com/", method: "GET", headers: {} }
    });
    // Resource-only host blocked on main-frame Document navigation
    session.emit("Fetch.requestPaused", {
        requestId: "r-cdn-doc",
        resourceType: "Document",
        frameId: "MAIN",
        request: { url: "https://cdn.example.net/", method: "GET", headers: {} }
    });
    // Allowed resource fetched & fulfilled
    session.emit("Fetch.requestPaused", {
        requestId: "r-cdn-js",
        resourceType: "Script",
        frameId: "MAIN",
        request: { url: "https://cdn.example.net/app.js", method: "GET", headers: {} }
    });
    // Child target attached -> Fetch.enable installed before resuming
    session.emit("Target.attachedToTarget", { sessionId: "CHILD_1", waitingForDebugger: true });

    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.ok(commands.some((c) => c.method === "Fetch.continueRequest" && c.params.requestId === "r-data"));
    assert.ok(commands.some((c) => c.method === "Fetch.failRequest" && c.params.requestId === "r-ws"));
    assert.ok(commands.some((c) => c.method === "Fetch.failRequest" && c.params.requestId === "r-redir"));
    assert.ok(commands.some((c) => c.method === "Fetch.failRequest" && c.params.requestId === "r-cdn-doc"));
    assert.ok(commands.some((c) => c.method === "Fetch.fulfillRequest" && c.params.requestId === "r-cdn-js"));
    assert.ok(childCommands.some((c) => c.method === "Fetch.enable"));
    assert.ok(childCommands.some((c) => c.method === "Runtime.runIfWaitingForDebugger"));

    const stats = controller.getStats();
    assert.equal(stats.requestsFulfilled, 1);
    assert.deepEqual(stats.blockedMainFrameRedirects, ["www.site.example.com", "cdn.example.net"]);
    assert.equal(stats.childTargetsAttached, 1);

    await controller.detach();
    assert.ok(commands.some((c) => c.method === "Fetch.disable"));
});

test("attachPinnedFetchToPage terminates child targets that fail interception instead of letting them continue", async () => {
    const commands = [];
    const session = new EventEmitter();
    session.send = async (method, params) => {
        commands.push({ method, params });
        if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "MAIN" } } };
        }
        return {};
    };
    session.detach = async () => {};
    session.connection = () => ({ session: () => null }); // simulate unattachable child session

    const page = {
        createCDPSession: async () => session,
        evaluateOnNewDocument: async () => {},
        browser: () => ({})
    };

    const controller = await attachPinnedFetchToPage(page, {
        targetHosts: new Set(["example.com"]),
        resourceHosts: new Set(["example.com"])
    });

    session.emit("Target.attachedToTarget", {
        sessionId: "UNATTACHABLE_CHILD",
        targetInfo: { targetId: "TARGET_99", type: "iframe" },
        waitingForDebugger: true
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.ok(
        commands.some((c) => c.method === "Target.closeTarget" && c.params?.targetId === "TARGET_99"),
        "Uninterceptable child target must be closed via Target.closeTarget"
    );
    assert.equal(
        commands.some((c) => c.method === "Runtime.runIfWaitingForDebugger"),
        false,
        "Uninterceptable child target must never be resumed"
    );
    const stats = controller.getStats();
    assert.equal(stats.childTargetAttachFailures, 1);
    assert.ok(stats.failedChildTargetReason);
    await controller.detach();
});

test("accessibilityTest fails closed if pinned CDP fetch cannot be established on Cloudflare", async () => {
    const validAccountId = "0123456789abcdef0123456789abcdef";
    const validSessionId = "1909cef7-23e8-4394-bc31-27404bf4348f";
    let deleteCalled = false;
    await assert.rejects(
        accessibilityTest("https://example.com/", {
            approvedHosts: new Set(["example.com"]),
            provider: "cloudflare",
            cloudflareConfig: { accountId: validAccountId, apiToken: "cf_test_token_1234567890abcdef" },
            pinnedFetchEnabled: true,
            createSession: async () => ({
                sessionId: validSessionId,
                webSocketDebuggerUrl: `wss://api.cloudflare.com/client/v4/accounts/${validAccountId}/browser-rendering/devtools/browser/${validSessionId}`
            }),
            connect: async () => ({
                newPage: async () => ({
                    setDefaultTimeout: () => {},
                    setDefaultNavigationTimeout: () => {},
                    setBypassServiceWorker: async () => {},
                    on: () => {},
                    createCDPSession: async () => {
                        throw new Error("CDP Fetch unavailable");
                    }
                }),
                close: async () => {}
            }),
            deleteSession: async () => {
                deleteCalled = true;
                return true;
            }
        }),
        { code: "SCANNER_PINNED_FETCH_UNAVAILABLE", status: 503 }
    );
    assert.equal(deleteCalled, true);
});
