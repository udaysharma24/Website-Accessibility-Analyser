import puppeteer from "puppeteer";
import pkg from "axe-core";
import {
    attachPinnedFetchToPage,
    ScanResourceLimitError
} from "./cdpPinnedFetch.js";
import {
    CloudflareBrowserError,
    createCloudflareBrowserSession,
    deleteCloudflareBrowserSession
} from "./cloudflareBrowser.js";
import {
    createBrowserRequestHandler,
    createScannerLaunchOptions,
    isSafeRedirectHostname,
    resolvePublicDestination,
    UrlSecurityError,
    validateScannerUrl
} from "./urlSecurity.js";

const MAX_PAGES_TO_SCAN = 5;
const MAX_DISCOVERED_LINKS_TO_INSPECT = 100;

export class BrowserInitializationError extends Error {
    constructor(message = "The accessibility scanning engine could not be initialized.", cause = null) {
        super(message, cause ? { cause } : undefined);
        this.name = "BrowserInitializationError";
        this.code = "BROWSER_INIT_FAILED";
        this.status = 503;
        this.isInfrastructureFailure = true;
    }
}

export function isBrowserInitializationFailure(error) {
    if (error instanceof BrowserInitializationError) {
        return true;
    }
    const message = String(error?.message || "");
    return /Failed to launch the browser process/i.test(message)
        || /sandbox\/linux\/services\/credentials\.cc/i.test(message)
        || /No usable sandbox/i.test(message)
        || /Could not find Chrome/i.test(message)
        || /Browser was not found at the configured executablePath/i.test(message);
}

function summarizeLaunchFailure(error) {
    const raw = String(error?.message || "unknown launch error");
    if (/credentials\.cc|CLONE_NEWUSER|No usable sandbox|Permission denied \(13\)/i.test(raw)) {
        return "linux_sandbox_permission_denied";
    }
    if (/Could not find Chrome|not found at the configured executablePath|ENOENT/i.test(raw)) {
        return "browser_executable_missing";
    }
    if (/error while loading shared libraries/i.test(raw)) {
        return "browser_shared_library_missing";
    }
    if (/Received signal 6|SIGABRT/i.test(raw)) {
        return "browser_aborted_during_launch";
    }
    return "browser_launch_failed";
}

export async function probeBrowserLaunch({
    proxyUrl,
    timeoutMs = 15000,
    launch = puppeteer.launch.bind(puppeteer)
} = {}) {
    const launchOptions = createScannerLaunchOptions(proxyUrl);
    let browser = null;
    try {
        browser = await launch({
            ...launchOptions,
            timeout: timeoutMs
        });
        return { ready: true, reason: null };
    } catch (error) {
        const reason = summarizeLaunchFailure(error);
        console.error(
            `[IntelliAccess] Scanner startup sandbox probe failed (${reason}). New scans remain disabled; authentication and API remain available.`
        );
        return {
            ready: false,
            reason,
            error: new BrowserInitializationError(
                "The accessibility scanning engine could not be initialized on this host.",
                error
            )
        };
    } finally {
        if (browser) {
            await closeBrowserAndWait(browser).catch((closeError) => {
                console.error("Failed to close browser after readiness probe:", closeError);
            });
        }
    }
}

function waitForBrowserExit(browserProcess) {
    if (!browserProcess
        || browserProcess.exitCode !== null
        || browserProcess.signalCode !== null) {
        return Promise.resolve();
    }
    return new Promise((resolve) => browserProcess.once("exit", resolve));
}

function waitForBrowserExitWithin(browserProcess, timeoutMs) {
    let timer;
    return Promise.race([
        waitForBrowserExit(browserProcess).then(() => true),
        new Promise((resolve) => {
            timer = setTimeout(() => resolve(false), timeoutMs);
        })
    ]).finally(() => clearTimeout(timer));
}

export async function closeBrowserAndWait(
    browser,
    { closeTimeoutMs = 5000, terminateGraceMs = 1000 } = {}
) {
    let closeTimer;
    const browserProcess = browser.process();
    try {
        await Promise.race([
            (async () => {
                await browser.close();
                await waitForBrowserExit(browserProcess);
            })(),
            new Promise((resolve, reject) => {
                closeTimer = setTimeout(
                    () => reject(new Error("Puppeteer browser shutdown timed out.")),
                    closeTimeoutMs
                );
            })
        ]);
        return;
    } catch (closeError) {
        if (browserProcess
            && browserProcess.exitCode === null
            && browserProcess.signalCode === null) {
            browserProcess.kill("SIGTERM");
            const exited = await waitForBrowserExitWithin(browserProcess, terminateGraceMs);
            if (!exited) {
                browserProcess.kill("SIGKILL");
                await waitForBrowserExit(browserProcess);
            }
        }
        throw closeError;
    } finally {
        clearTimeout(closeTimer);
    }
}

export async function closeRemoteBrowser(browser, { closeTimeoutMs = 5000 } = {}) {
    let closeTimer;
    try {
        await Promise.race([
            browser.close(),
            new Promise((_resolve, reject) => {
                closeTimer = setTimeout(
                    () => reject(new Error("Remote browser close timed out.")),
                    closeTimeoutMs
                );
            })
        ]);
    } catch {
        try {
            await browser.disconnect?.();
        } catch {
            // Remote session will be terminated explicitly via DELETE API.
        }
    } finally {
        clearTimeout(closeTimer);
    }
}

export default async function accessibilityTest(website, {
    approvedHosts,
    scanPolicy,
    proxyUrl,
    provider = "local",
    cloudflareConfig = null,
    pinnedFetchEnabled = true,
    pinnedFetchLimits = undefined,
    pinnedFetchResolver = undefined,
    connect = puppeteer.connect.bind(puppeteer),
    createSession = createCloudflareBrowserSession,
    deleteSession = deleteCloudflareBrowserSession
} = {}) {
    if (typeof website !== "string") {
        throw new TypeError("A website URL is required.");
    }
    if (provider !== "local" && provider !== "cloudflare") {
        throw new TypeError(`Unsupported scanner provider: ${provider}`);
    }
    const targetHosts = scanPolicy
        ? new Set(scanPolicy.targetHosts)
        : approvedHosts;
    const resourceHosts = scanPolicy
        ? new Set(scanPolicy.resourceHosts)
        : approvedHosts;

    const start = Date.now();
    const deadline = start + 90000;
    const remainingTime = () => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
            const error = new Error("Accessibility scan exceeded its 90-second time limit.");
            error.name = "TimeoutError";
            throw error;
        }
        return remaining;
    };
    const withinTimeLimit = (operation) => {
        let timer;
        const timeout = new Promise((resolve, reject) => {
            timer = setTimeout(() => {
                const error = new Error("Accessibility scan exceeded its 90-second time limit.");
                error.name = "TimeoutError";
                reject(error);
            }, remainingTime());
        });

        return Promise.race([operation, timeout]).finally(() => clearTimeout(timer));
    };

    const launchOptions = provider === "local"
        ? createScannerLaunchOptions(proxyUrl)
        : null;
    const initialDestination = await withinTimeLimit(resolvePublicDestination(
        website,
        undefined,
        targetHosts
    ));
    const initialUrl = initialDestination.url.href;
    const { source: axesource } = pkg;

    let browser;
    let remoteSession = null;
    let pinnedFetchController = null;
    let scanError;
    const blockedMainFrameRedirects = new Set();
    const blockedResourceHosts = new Set();
    try {
        if (provider === "cloudflare") {
            const allowedHosts = new Set([
                ...(targetHosts instanceof Set ? targetHosts : []),
                ...(resourceHosts instanceof Set ? resourceHosts : [])
            ]);
            remoteSession = await withinTimeLimit(createSession({
                config: cloudflareConfig,
                allowedHosts,
                keepAliveMs: Math.min(90000, Math.max(30000, remainingTime())),
                timeoutMs: Math.min(20000, remainingTime())
            }));
            try {
                browser = await withinTimeLimit(connect({
                    browserWSEndpoint: remoteSession.webSocketDebuggerUrl,
                    headers: {
                        Authorization: `Bearer ${cloudflareConfig.apiToken}`
                    }
                }));
            } catch (connectError) {
                console.error(
                    "[IntelliAccess] Remote Cloudflare CDP connection failed; terminating session."
                );
                throw new CloudflareBrowserError(
                    "BROWSER_INIT_FAILED",
                    "The accessibility scanning engine could not be connected right now. This is an IntelliAccess service issue, not a problem with your website.",
                    503,
                    { cause: connectError }
                );
            }
        } else {
            try {
                browser = await puppeteer.launch({
                    ...launchOptions,
                    timeout: Math.min(30000, remainingTime())
                });
            } catch (launchError) {
                if (isBrowserInitializationFailure(launchError)) {
                    const reason = summarizeLaunchFailure(launchError);
                    console.error(
                        `[IntelliAccess] Browser launch failed (${reason}); aborting scan without disabling sandbox.`
                    );
                    throw new BrowserInitializationError(
                        "The accessibility scanning engine could not be started right now. This is an IntelliAccess service issue, not a problem with your website.",
                        launchError
                    );
                }
                throw launchError;
            }
        }

        const page = await browser.newPage();
        page.setDefaultTimeout(15000);
        page.setDefaultNavigationTimeout(30000);
        await page.setBypassServiceWorker(true);
        page.on("popup", (popup) => {
            popup.close().catch((error) => {
                console.warn("Could not close a scanner popup:", error.message);
            });
        });

        const usePinnedFetch = provider === "cloudflare" && pinnedFetchEnabled === true;
        if (usePinnedFetch) {
            try {
                pinnedFetchController = await attachPinnedFetchToPage(page, {
                    targetHosts,
                    resourceHosts,
                    ...(pinnedFetchLimits ? { limits: pinnedFetchLimits } : {}),
                    ...(pinnedFetchResolver ? { resolver: pinnedFetchResolver } : {})
                });
            } catch (attachError) {
                console.error(
                    "[IntelliAccess] Failed to initialize Render-pinned CDP fetch interception; aborting scan closed."
                );
                throw new CloudflareBrowserError(
                    "SCANNER_PINNED_FETCH_UNAVAILABLE",
                    "Secure network interception could not be established for this scan. Scanning was aborted safely.",
                    503,
                    { cause: attachError }
                );
            }
        } else {
            await page.setRequestInterception(true);
            page.on("request", createBrowserRequestHandler({
                targetHosts,
                resourceHosts,
                onBlocked({ url: blockedUrl, isMainFrameNavigation, code }) {
                    if (code !== "DOMAIN_NOT_APPROVED") {
                        return;
                    }
                    try {
                        const host = new URL(blockedUrl).hostname.toLowerCase().replace(/\.+$/, "");
                        if (!isSafeRedirectHostname(host)) {
                            return;
                        }
                        if (isMainFrameNavigation) {
                            blockedMainFrameRedirects.add(host);
                        } else if (blockedResourceHosts.size < 20) {
                            blockedResourceHosts.add(host);
                        }
                    } catch {
                        // Ignore malformed blocked URLs.
                    }
                }
            }));
            await page.evaluateOnNewDocument(() => {
                window.open = () => null;
            });
            const cdpSession = await page.createCDPSession();
            await cdpSession.send("Network.enable");
            await cdpSession.send("Network.setBlockedURLs", {
                urls: ["ws://*", "wss://*"]
            });
        }

        await page.goto(initialUrl, {
            waitUntil: "networkidle2",
            timeout: Math.min(30000, remainingTime())
        });

        const baseOrigin = initialDestination.url.origin;
        const links = await withinTimeLimit(page.evaluate((origin, linkLimit, inspectLimit) => {
            const found = [];
            const anchors = document.querySelectorAll("a[href]");
            const inspected = Math.min(anchors.length, inspectLimit);
            for (let index = 0; index < inspected && found.length < linkLimit; index += 1) {
                const href = anchors[index].href;
                try {
                    if (new URL(href).origin === origin) {
                        found.push(href);
                    }
                } catch {
                    continue;
                }
            }
            return found;
        }, baseOrigin, MAX_PAGES_TO_SCAN - 1, MAX_DISCOVERED_LINKS_TO_INSPECT));

        const filteredLinks = [];
        for (const link of links) {
            try {
                const destination = validateScannerUrl(link, targetHosts);
                if (destination.origin === baseOrigin) {
                    filteredLinks.push(destination.href);
                }
            } catch (error) {
                console.warn(
                    "Skipping an unauthorized discovered scan link:",
                    error.code || "URL_VALIDATION_FAILED"
                );
            }
        }
        const pagesToScan = [...new Set([initialUrl, ...filteredLinks])]
            .slice(0, MAX_PAGES_TO_SCAN);
        const allResults = [];

        for (const url of pagesToScan) {
            remainingTime();
            console.log(`Scanning: ${url}`);
            await page.goto(url, {
                waitUntil: "networkidle2",
                timeout: Math.min(30000, remainingTime())
            });

            await withinTimeLimit(page.evaluate((source) => {
                eval(source);
            }, axesource));

            const results = await withinTimeLimit(page.evaluate(async () => await axe.run()));
            remainingTime();
            allResults.push({
                page: url,
                violations: results.violations.map(v => ({
                    id: v.id,
                    impact: v.impact,
                    description: v.description,
                    help: v.help,
                    helpUrl: v.helpUrl,
                    nodes: v.nodes.map(n => ({
                        target: n.target,
                        html: n.html,
                        failureSummary: n.failureSummary
                    }))
                }))
            });
            console.log(`Violations found on ${url}: ${results.violations.length}`);
        }

        remainingTime();
        if (pinnedFetchController) {
            const pfStats = pinnedFetchController.getStats();
            if (pfStats.childTargetAttachFailures > 0) {
                throw new CloudflareBrowserError(
                    "SCANNER_PINNED_FETCH_UNAVAILABLE",
                    pfStats.failedChildTargetReason || "A child browser target could not be isolated and was terminated safely.",
                    503
                );
            }
            if (pfStats.limitExceeded) {
                throw new ScanResourceLimitError(
                    pfStats.limitReason || "The website exceeded the scanner resource size limit.",
                    {
                        totalDecodedBytes: pfStats.totalDecodedBytes,
                        oversizedResourceHosts: pfStats.oversizedResourceHosts
                    }
                );
            }
            console.info(
                `[IntelliAccess] Pinned CDP fetch summary for ${initialDestination.url.hostname}: fulfilled=${pfStats.requestsFulfilled}, blocked=${pfStats.requestsBlocked}, blockedCritical=${pfStats.blockedCriticalResources}, decodedBytes=${pfStats.totalDecodedBytes}, peakResponseBytes=${pfStats.peakSingleResponseBytes}, childTargets=${pfStats.childTargetsAttached}, childFailures=${pfStats.childTargetAttachFailures}`
            );
            if (pfStats.blockedResourceHosts.length > 0) {
                console.warn(
                    `Scanner blocked unauthorized subresource hosts for ${initialDestination.url.hostname}: ${pfStats.blockedResourceHosts.join(", ")}`
                );
            }
            if (pfStats.oversizedResourceHosts.length > 0) {
                console.warn(
                    `Scanner skipped oversized subresource hosts for ${initialDestination.url.hostname}: ${pfStats.oversizedResourceHosts.join(", ")}`
                );
            }
        } else if (blockedResourceHosts.size > 0) {
            console.warn(
                `Scanner blocked unauthorized subresource hosts for ${initialDestination.url.hostname}: ${[...blockedResourceHosts].join(", ")}`
            );
        }
        console.log(`Multi-page scan completed in ${(Date.now() - start) / 1000}s`);
        return allResults;
    } catch (error) {
        if (pinnedFetchController) {
            const pfStats = pinnedFetchController.getStats();
            if (pfStats.childTargetAttachFailures > 0 && !(error instanceof CloudflareBrowserError)) {
                error = new CloudflareBrowserError(
                    "SCANNER_PINNED_FETCH_UNAVAILABLE",
                    pfStats.failedChildTargetReason || "A child browser target could not be isolated and was terminated safely.",
                    503
                );
            } else if (pfStats.limitExceeded && !(error instanceof ScanResourceLimitError)) {
                error = new ScanResourceLimitError(
                    pfStats.limitReason || "The website exceeded the scanner resource size limit.",
                    {
                        totalDecodedBytes: pfStats.totalDecodedBytes,
                        oversizedResourceHosts: pfStats.oversizedResourceHosts
                    }
                );
            }
            for (const host of pfStats.blockedMainFrameRedirects) {
                blockedMainFrameRedirects.add(host);
            }
            for (const host of pfStats.blockedResourceHosts) {
                blockedResourceHosts.add(host);
            }
        }
        if (!(error instanceof UrlSecurityError)) {
            const errorMessage = String(error?.message || "");
            if (blockedMainFrameRedirects.size > 0
                && (/ERR_BLOCKED_BY_CLIENT/i.test(errorMessage)
                    || /net::ERR_ABORTED/i.test(errorMessage))) {
                const redirectHostname = [...blockedMainFrameRedirects][0];
                const originalHostname = initialDestination.url.hostname.toLowerCase().replace(/\.+$/, "");
                error = new UrlSecurityError(
                    "REDIRECT_NOT_APPROVED",
                    `This website redirected to ${redirectHostname}, which is not approved for scanning. Request domain approval for ${redirectHostname} before scanning.`,
                    403,
                    { redirectHostname, originalHostname }
                );
            } else if (blockedResourceHosts.size > 0
                && /ERR_BLOCKED_BY_CLIENT/i.test(errorMessage)) {
                const hosts = [...blockedResourceHosts];
                error = new UrlSecurityError(
                    "RESOURCE_HOSTS_RESTRICTED",
                    `External supporting resources required to load this page were blocked because they are not approved for your account (${hosts.join(", ")}). Request supporting resource approval if needed.`,
                    403,
                    { blockedResourceHosts: hosts }
                );
            }
        }
        scanError = error;
        console.error("Accessibility scan failed:", error);
        throw error;
    } finally {
        if (pinnedFetchController) {
            await pinnedFetchController.detach().catch(() => {});
        }
        if (browser) {
            if (provider === "cloudflare") {
                await closeRemoteBrowser(browser);
            } else {
                try {
                    await closeBrowserAndWait(browser);
                } catch (closeError) {
                    console.error("Failed to close Puppeteer browser:", closeError);
                    if (!scanError) {
                        throw closeError;
                    }
                }
            }
        }
        if (remoteSession) {
            await deleteSession({
                config: cloudflareConfig,
                sessionId: remoteSession.sessionId
            });
        }
    }
}