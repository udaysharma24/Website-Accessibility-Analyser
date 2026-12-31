import http from "node:http";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";
import { lookup as dnsLookup } from "node:dns/promises";
import {
    areSameIpAddress,
    createPinnedLookup,
    isPublicIp,
    isSafeRedirectHostname,
    resolvePublicDestination,
    UrlSecurityError,
    validateScannerUrl
} from "./urlSecurity.js";

export const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_SCAN_BYTES = 15 * 1024 * 1024;
export const DEFAULT_MAX_CONCURRENT_FETCHES = 6;
export const DEFAULT_FETCH_TIMEOUT_MS = 10000;
export const DEFAULT_MAX_REDIRECTS = 5;

const ALLOWED_REQUEST_METHODS = new Set([
    "GET",
    "HEAD",
    "POST",
    "PUT",
    "PATCH",
    "DELETE",
    "OPTIONS"
]);

const STRIPPED_REQUEST_HEADERS = new Set([
    "host",
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "content-length",
    "accept-encoding"
]);

const STRIPPED_RESPONSE_HEADERS = new Set([
    "content-encoding",
    "content-length",
    "transfer-encoding",
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "upgrade",
    "alt-svc"
]);

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export class ScanResourceLimitError extends UrlSecurityError {
    constructor(message, details = null) {
        super("SCAN_RESOURCE_LIMIT_EXCEEDED", message, 422, details);
        this.name = "ScanResourceLimitError";
    }
}

export function shouldEnableCloudflarePinnedFetch(env = process.env) {
    const raw = env?.CLOUDFLARE_PINNED_FETCH;
    if (typeof raw !== "string" || !raw.trim()) {
        return true;
    }
    return raw.trim().toLowerCase() !== "false";
}

function readBoundedInt(raw, fallback, min, max) {
    if (raw === undefined || raw === null || raw === "") {
        return fallback;
    }
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
        return fallback;
    }
    return parsed;
}

export function getPinnedFetchLimits(env = process.env) {
    return Object.freeze({
        maxResponseBytes: readBoundedInt(
            env?.CLOUDFLARE_MAX_RESPONSE_BYTES,
            DEFAULT_MAX_RESPONSE_BYTES,
            64 * 1024,
            10 * 1024 * 1024
        ),
        maxScanBytes: readBoundedInt(
            env?.CLOUDFLARE_MAX_SCAN_BYTES,
            DEFAULT_MAX_SCAN_BYTES,
            512 * 1024,
            50 * 1024 * 1024
        ),
        maxConcurrentFetches: readBoundedInt(
            env?.CLOUDFLARE_MAX_CONCURRENT_FETCHES,
            DEFAULT_MAX_CONCURRENT_FETCHES,
            1,
            16
        ),
        timeoutMs: readBoundedInt(
            env?.CLOUDFLARE_FETCH_TIMEOUT_MS,
            DEFAULT_FETCH_TIMEOUT_MS,
            1000,
            30000
        )
    });
}

export function buildForwardRequestHeaders(rawHeaders = {}, hostHeader = "") {
    const forwarded = {};
    if (rawHeaders && typeof rawHeaders === "object") {
        for (const [key, value] of Object.entries(rawHeaders)) {
            if (typeof value !== "string") {
                continue;
            }
            const lower = key.toLowerCase();
            if (STRIPPED_REQUEST_HEADERS.has(lower)
                || lower.startsWith("x-intelliaccess-")
                || lower.startsWith("cf-brapi-")
                || lower.startsWith("x-forwarded-")
                || lower === "x-real-ip"
                || lower === "x-vercel-forwarded-for") {
                continue;
            }
            if (/[\r\n]/.test(value)) {
                continue;
            }
            forwarded[key] = value;
        }
    }
    if (hostHeader) {
        forwarded.Host = hostHeader;
    }
    forwarded["Accept-Encoding"] = "gzip, deflate, br";
    forwarded.Connection = "close";
    return forwarded;
}

export function buildFulfillResponseHeaders(rawHeaders = []) {
    const headers = [];
    for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
        const name = String(rawHeaders[index] || "");
        const value = String(rawHeaders[index + 1] ?? "");
        const lower = name.toLowerCase();
        if (!name || STRIPPED_RESPONSE_HEADERS.has(lower)) {
            continue;
        }
        headers.push({ name, value });
    }
    return headers;
}

function createDecompressor(contentEncoding) {
    const encoding = String(contentEncoding || "").trim().toLowerCase();
    if (!encoding || encoding === "identity") {
        return null;
    }
    if (encoding === "gzip" || encoding === "x-gzip") {
        return zlib.createGunzip();
    }
    if (encoding === "deflate") {
        return zlib.createInflate();
    }
    if (encoding === "br") {
        return zlib.createBrotliDecompress();
    }
    throw new UrlSecurityError(
        "UNSUPPORTED_CONTENT_ENCODING",
        "The target website returned an unsupported compression format.",
        502
    );
}

function readBoundedResponseBody(response, maxBytes) {
    return new Promise((resolve, reject) => {
        const encoding = response.headers?.["content-encoding"];
        let decompressor = null;
        try {
            decompressor = createDecompressor(encoding);
        } catch (error) {
            response.destroy();
            reject(error);
            return;
        }

        const chunks = [];
        let compressedBytes = 0;
        let decodedBytes = 0;
        let settled = false;

        const fail = (error) => {
            if (settled) {
                return;
            }
            settled = true;
            if (decompressor && !decompressor.destroyed) {
                decompressor.destroy();
            }
            if (!response.destroyed) {
                response.destroy();
            }
            reject(error);
        };

        const succeed = () => {
            if (settled) {
                return;
            }
            settled = true;
            resolve(Buffer.concat(chunks));
        };

        response.on("error", fail);
        response.on("data", (chunk) => {
            compressedBytes += chunk.length;
            if (compressedBytes > maxBytes) {
                fail(new ScanResourceLimitError(
                    `A website resource exceeded the ${Math.round(maxBytes / 1024)} KB response limit.`
                ));
            }
        });

        const output = decompressor || response;
        if (decompressor) {
            decompressor.on("error", (error) => {
                fail(new UrlSecurityError(
                    "RESPONSE_DECOMPRESS_FAILED",
                    "The target website returned a malformed compressed response.",
                    502
                ));
                return error;
            });
            response.pipe(decompressor);
        }

        output.on("data", (chunk) => {
            decodedBytes += chunk.length;
            if (decodedBytes > maxBytes) {
                fail(new ScanResourceLimitError(
                    `A website resource exceeded the ${Math.round(maxBytes / 1024)} KB decoded size limit.`
                ));
                return;
            }
            chunks.push(chunk);
        });
        output.on("end", succeed);
        output.on("error", fail);
        response.on("aborted", () => fail(new Error("Upstream response was aborted.")));
    });
}

export function pinnedFetchResource({
    url,
    method = "GET",
    headers = {},
    postData = null,
    approvedHosts,
    resolver = dnsLookup,
    timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
    maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
    signal = null,
    transportOverride = null
} = {}) {
    return (async () => {
        const normalizedMethod = String(method || "GET").toUpperCase();
        if (!ALLOWED_REQUEST_METHODS.has(normalizedMethod)) {
            throw new UrlSecurityError(
                "UNSUPPORTED_REQUEST_METHOD",
                `Unsupported HTTP method: ${normalizedMethod}.`,
                405
            );
        }
        const destination = await resolvePublicDestination(url, resolver, approvedHosts);
        const targetUrl = destination.url;
        const hostname = targetUrl.hostname.replace(/^\[|\]$/g, "");
        const pinnedAddress = destination.pinnedAddress.address;
        const lookup = createPinnedLookup(pinnedAddress);
        const transport = transportOverride
            || (targetUrl.protocol === "https:" ? https : http);
        const agent = new transport.Agent({ lookup, keepAlive: false });
        const forwardedHeaders = buildForwardRequestHeaders(headers, targetUrl.host);
        const bodyBuffer = postData !== null && postData !== undefined && postData !== ""
            ? Buffer.from(postData, "utf8")
            : null;
        if (bodyBuffer && !["GET", "HEAD"].includes(normalizedMethod)) {
            forwardedHeaders["Content-Length"] = String(bodyBuffer.length);
        }

        return new Promise((resolve, reject) => {
            let settled = false;
            let request;
            let abortListener;
            const cleanup = () => {
                clearTimeout(timer);
                if (signal && abortListener) {
                    signal.removeEventListener("abort", abortListener);
                }
                agent.destroy();
            };
            const finish = (error, result) => {
                if (settled) {
                    return;
                }
                settled = true;
                cleanup();
                if (error) {
                    reject(error);
                } else {
                    resolve(result);
                }
            };

            const timer = setTimeout(() => {
                const err = new Error("Pinned resource fetch timed out.");
                err.code = "URL_FETCH_TIMEOUT";
                request?.destroy(err);
            }, timeoutMs);

            if (signal) {
                if (signal.aborted) {
                    finish(Object.assign(new Error("Pinned resource fetch cancelled."), { code: "ABORTED" }));
                    return;
                }
                abortListener = () => {
                    const err = Object.assign(new Error("Pinned resource fetch cancelled."), { code: "ABORTED" });
                    request?.destroy(err);
                    finish(err);
                };
                signal.addEventListener("abort", abortListener, { once: true });
            }

            try {
                request = transport.request({
                    protocol: targetUrl.protocol,
                    hostname,
                    port: targetUrl.port || (targetUrl.protocol === "https:" ? 443 : 80),
                    method: normalizedMethod,
                    path: `${targetUrl.pathname}${targetUrl.search}`,
                    headers: forwardedHeaders,
                    servername: targetUrl.protocol === "https:" && !net.isIP(hostname)
                        ? hostname
                        : undefined,
                    rejectUnauthorized: true,
                    agent,
                    lookup
                }, (response) => {
                    const statusCode = response.statusCode || 502;
                    const responseHeaders = buildFulfillResponseHeaders(response.rawHeaders || []);
                    const location = response.headers?.location || null;

                    // Do not buffer bodies for HEAD, 204, 304, or redirects.
                    if (normalizedMethod === "HEAD"
                        || statusCode === 204
                        || statusCode === 304
                        || REDIRECT_STATUSES.has(statusCode)) {
                        response.resume();
                        finish(null, {
                            statusCode,
                            responseHeaders,
                            body: Buffer.alloc(0),
                            location,
                            pinnedAddress,
                            url: targetUrl.href
                        });
                        return;
                    }

                    readBoundedResponseBody(response, maxResponseBytes)
                        .then((body) => finish(null, {
                            statusCode,
                            responseHeaders,
                            body,
                            location,
                            pinnedAddress,
                            url: targetUrl.href
                        }))
                        .catch((err) => finish(err));
                });

                request.on("socket", (socket) => {
                    const verifyPeer = () => {
                        if (!isPublicIp(socket.remoteAddress)
                            || !areSameIpAddress(socket.remoteAddress, pinnedAddress)) {
                            request.destroy(new UrlSecurityError(
                                "NON_PUBLIC_DESTINATION",
                                "The connection resolved to an unexpected destination address.",
                                403
                            ));
                        }
                    };
                    if (socket.connecting) {
                        socket.once("connect", verifyPeer);
                    } else {
                        verifyPeer();
                    }
                });

                request.on("error", (error) => finish(error));
                if (bodyBuffer && !["GET", "HEAD"].includes(normalizedMethod)) {
                    request.write(bodyBuffer);
                }
                request.end();
            } catch (error) {
                finish(error);
            }
        });
    })();
}

function createSemaphore(maxConcurrent) {
    let active = 0;
    const queue = [];
    const acquire = () => {
        if (active < maxConcurrent) {
            active += 1;
            return Promise.resolve();
        }
        return new Promise((resolve) => queue.push(resolve));
    };
    const release = () => {
        const next = queue.shift();
        if (next) {
            next();
        } else {
            active = Math.max(0, active - 1);
        }
    };
    return { acquire, release };
}

function isLocalInlineScheme(rawUrl) {
    return /^(?:data|blob|about):/i.test(rawUrl);
}

function isMainFrameNavigationRequest(event, mainFrameId) {
    if (event?.resourceType === "Document") {
        if (!mainFrameId) {
            return true;
        }
        return !event.frameId || event.frameId === mainFrameId;
    }
    return false;
}

export async function attachPinnedFetchToPage(page, {
    targetHosts,
    resourceHosts,
    resolver = dnsLookup,
    limits = getPinnedFetchLimits(process.env),
    maxRedirects = DEFAULT_MAX_REDIRECTS,
    fetcher = pinnedFetchResource
} = {}) {
    const mainSession = await page.createCDPSession();
    const attachedSessions = new Set([mainSession]);
    const abortController = new AbortController();
    const semaphore = createSemaphore(limits.maxConcurrentFetches);
    let mainFrameId = null;
    try {
        const tree = await mainSession.send("Page.getFrameTree");
        mainFrameId = tree?.frameTree?.frame?.id || null;
    } catch {
        // Fallback: treat Document requests without known sub-frame as main frame.
    }

    const stats = {
        requestsFulfilled: 0,
        requestsBlocked: 0,
        totalDecodedBytes: 0,
        peakSingleResponseBytes: 0,
        redirectCount: 0,
        limitExceeded: false,
        limitReason: null,
        blockedMainFrameRedirects: new Set(),
        blockedResourceHosts: new Set(),
        oversizedResourceHosts: new Set(),
        childTargetsAttached: 0,
        childTargetAttachFailures: 0,
        blockedCriticalResources: 0,
        failedChildTargetReason: null
    };

    const failRequest = (session, requestId, reason = "BlockedByClient") =>
        session.send("Fetch.failRequest", { requestId, errorReason: reason }).catch(() => {});

    const handleRequestPaused = (session) => async (event) => {
        const { requestId, request } = event;
        const rawUrl = String(request?.url || "");
        const isMainFrame = isMainFrameNavigationRequest(event, mainFrameId);

        if (isLocalInlineScheme(rawUrl)) {
            await session.send("Fetch.continueRequest", { requestId }).catch(() => {});
            return;
        }

        if (/^(?:wss?|ftp|file|chrome|javascript):/i.test(rawUrl)) {
            stats.requestsBlocked += 1;
            await failRequest(session, requestId, "BlockedByClient");
            return;
        }

        if (abortController.signal.aborted || stats.limitExceeded) {
            stats.requestsBlocked += 1;
            await failRequest(session, requestId, "BlockedByClient");
            return;
        }

        const allowlist = isMainFrame ? targetHosts : resourceHosts;
        let parsedUrl;
        try {
            parsedUrl = validateScannerUrl(rawUrl, allowlist);
        } catch (error) {
            stats.requestsBlocked += 1;
            if (error?.code === "DOMAIN_NOT_APPROVED") {
                try {
                    const host = new URL(rawUrl).hostname.toLowerCase().replace(/\.+$/, "");
                    if (isSafeRedirectHostname(host)) {
                        if (isMainFrame) {
                            stats.blockedMainFrameRedirects.add(host);
                        } else if (stats.blockedResourceHosts.size < 20) {
                            stats.blockedResourceHosts.add(host);
                        }
                    }
                } catch {
                    // ignore malformed hostnames
                }
            }
            await failRequest(session, requestId, "BlockedByClient");
            return;
        }

        await semaphore.acquire();
        try {
            if (abortController.signal.aborted || stats.limitExceeded) {
                stats.requestsBlocked += 1;
                await failRequest(session, requestId, "Aborted");
                return;
            }
            const remainingScanBytes = Math.max(0, limits.maxScanBytes - stats.totalDecodedBytes);
            if (remainingScanBytes <= 0) {
                stats.limitExceeded = true;
                stats.limitReason = `Cumulative scan response size exceeded ${Math.round(limits.maxScanBytes / (1024 * 1024))} MB.`;
                stats.requestsBlocked += 1;
                await failRequest(session, requestId, "BlockedByClient");
                return;
            }

            const result = await fetcher({
                url: parsedUrl.href,
                method: request.method,
                headers: request.headers,
                postData: request.postData || null,
                approvedHosts: allowlist,
                resolver,
                timeoutMs: limits.timeoutMs,
                maxResponseBytes: Math.min(limits.maxResponseBytes, remainingScanBytes),
                signal: abortController.signal
            });

            if (REDIRECT_STATUSES.has(result.statusCode) && result.location) {
                stats.redirectCount += 1;
                if (stats.redirectCount > maxRedirects) {
                    stats.requestsBlocked += 1;
                    await failRequest(session, requestId, "BlockedByClient");
                    return;
                }
            }

            stats.totalDecodedBytes += result.body.length;
            if (result.body.length > stats.peakSingleResponseBytes) {
                stats.peakSingleResponseBytes = result.body.length;
            }
            if (stats.totalDecodedBytes > limits.maxScanBytes) {
                stats.limitExceeded = true;
                stats.limitReason = `Cumulative scan response size exceeded ${Math.round(limits.maxScanBytes / (1024 * 1024))} MB.`;
                stats.requestsBlocked += 1;
                await failRequest(session, requestId, "BlockedByClient");
                return;
            }

            stats.requestsFulfilled += 1;
            const fulfillPayload = {
                requestId,
                responseCode: result.statusCode,
                responseHeaders: result.responseHeaders
            };
            if (result.body.length > 0) {
                fulfillPayload.body = result.body.toString("base64");
            }
            await session.send("Fetch.fulfillRequest", fulfillPayload);
        } catch (error) {
            stats.requestsBlocked += 1;
            if (error instanceof ScanResourceLimitError) {
                try {
                    const host = parsedUrl.hostname.toLowerCase().replace(/\.+$/, "");
                    if (stats.oversizedResourceHosts.size < 20) {
                        stats.oversizedResourceHosts.add(host);
                    }
                } catch {
                    // ignore
                }
                if (isMainFrame || isCriticalResource(event?.resourceType) || stats.totalDecodedBytes >= limits.maxScanBytes) {
                    stats.limitExceeded = true;
                    stats.limitReason = error.message;
                }
            } else if (error?.code === "DOMAIN_NOT_APPROVED" || error?.code === "NON_PUBLIC_DESTINATION") {
                if (isMainFrame) {
                    const host = parsedUrl.hostname.toLowerCase().replace(/\.+$/, "");
                    if (isSafeRedirectHostname(host)) {
                        stats.blockedMainFrameRedirects.add(host);
                    }
                } else if (isCriticalResource(event?.resourceType)) {
                    stats.blockedCriticalResources += 1;
                }
            }
            await failRequest(session, requestId, "BlockedByClient");
        } finally {
            semaphore.release();
        }
    };

    const hardenChildSession = async (session) => {
        await session.send("Network.enable");
        await session.send("Network.setBlockedURLs", { urls: ["ws://*", "wss://*"] });
        await session.send("Fetch.enable", {
            patterns: [{ urlPattern: "*", requestStage: "Request" }]
        });
        session.on("Fetch.requestPaused", handleRequestPaused(session));
    };

    const CRITICAL_RESOURCE_TYPES = new Set([
        "Document",
        "Stylesheet",
        "Script"
    ]);
    const isCriticalResource = (resourceType) => CRITICAL_RESOURCE_TYPES.has(resourceType);

    const terminateUninterceptedChild = async (parentSession, targetInfo, sessionId) => {
        const targetId = targetInfo?.targetId;
        if (targetId) {
            await parentSession.send("Target.closeTarget", { targetId }).catch(() => {});
        }
        await parentSession.send("Target.detachFromTarget", { sessionId }).catch(() => {});
        stats.failedChildTargetReason = "Failed to establish pinned network interception on a child browser target.";
        abortController.abort();
    };

    const attachAutoTargetHandler = (session) => {
        session.on("Target.attachedToTarget", async ({ sessionId, targetInfo, waitingForDebugger }) => {
            try {
                const browser = page.browser?.();
                const childConnection = mainSession.connection?.()
                    || browser?._connection?.();
                const childSession = childConnection?.session?.(sessionId);
                if (!childSession) {
                    stats.childTargetAttachFailures += 1;
                    await terminateUninterceptedChild(session, targetInfo, sessionId);
                    return;
                }
                attachedSessions.add(childSession);
                await hardenChildSession(childSession);
                attachAutoTargetHandler(childSession);
                await childSession.send("Target.setAutoAttach", {
                    autoAttach: true,
                    waitForDebuggerOnStart: true,
                    flatten: true
                }).catch(() => {});
                stats.childTargetsAttached += 1;
                if (waitingForDebugger) {
                    await childSession.send("Runtime.runIfWaitingForDebugger").catch(() => {});
                }
            } catch {
                stats.childTargetAttachFailures += 1;
                await terminateUninterceptedChild(session, targetInfo, sessionId);
            }
        });
    };

    await hardenChildSession(mainSession);
    attachAutoTargetHandler(mainSession);
    await mainSession.send("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true
    }).catch(() => {
        // Older CDP targets may reject auto-attach on the page session;
        // fail-closed check occurs if an un-intercepted target is attempted.
    });

    // Harden JS-level non-HTTP primitives (defense-in-depth, NOT a hard kernel boundary).
    await page.evaluateOnNewDocument(() => {
        window.open = () => null;
        try {
            Object.defineProperty(window, "RTCPeerConnection", {
                value: undefined,
                configurable: false,
                writable: false
            });
            Object.defineProperty(window, "webkitRTCPeerConnection", {
                value: undefined,
                configurable: false,
                writable: false
            });
        } catch {
            // ignore non-configurable globals
        }
        try {
            if (navigator.serviceWorker) {
                navigator.serviceWorker.register = () =>
                    Promise.reject(new DOMException("Service workers are disabled during auditing.", "SecurityError"));
            }
        } catch {
            // ignore
        }
    });

    return {
        getStats() {
            return {
                requestsFulfilled: stats.requestsFulfilled,
                requestsBlocked: stats.requestsBlocked,
                totalDecodedBytes: stats.totalDecodedBytes,
                peakSingleResponseBytes: stats.peakSingleResponseBytes,
                limitExceeded: stats.limitExceeded,
                limitReason: stats.limitReason,
                blockedMainFrameRedirects: [...stats.blockedMainFrameRedirects],
                blockedResourceHosts: [...stats.blockedResourceHosts],
                oversizedResourceHosts: [...stats.oversizedResourceHosts],
                blockedCriticalResources: stats.blockedCriticalResources,
                childTargetsAttached: stats.childTargetsAttached,
                childTargetAttachFailures: stats.childTargetAttachFailures,
                failedChildTargetReason: stats.failedChildTargetReason
            };
        },
        async detach() {
            abortController.abort();
            for (const session of attachedSessions) {
                await session.send("Fetch.disable").catch(() => {});
                await session.detach?.().catch(() => {});
            }
            attachedSessions.clear();
        }
    };
}
