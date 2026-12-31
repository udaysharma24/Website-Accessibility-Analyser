import puppeteer from "puppeteer";
import pkg from "axe-core";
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

export default async function accessibilityTest(website, {
    approvedHosts,
    scanPolicy,
    proxyUrl
} = {}) {
    if (typeof website !== "string") {
        throw new TypeError("A website URL is required.");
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

    const launchOptions = createScannerLaunchOptions(proxyUrl);
    const initialDestination = await withinTimeLimit(resolvePublicDestination(
        website,
        undefined,
        targetHosts
    ));
    const initialUrl = initialDestination.url.href;
    const { source: axesource } = pkg;

    let browser;
    let scanError;
    const blockedMainFrameRedirects = new Set();
    const blockedResourceHosts = new Set();
    try {
        browser = await puppeteer.launch({
            ...launchOptions,
            timeout: Math.min(30000, remainingTime())
        });

        const page = await browser.newPage();
        page.setDefaultTimeout(15000);
        page.setDefaultNavigationTimeout(30000);
        await page.setBypassServiceWorker(true);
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
        page.on("popup", (popup) => {
            popup.close().catch((error) => {
                console.warn("Could not close a scanner popup:", error.message);
            });
        });
        await page.evaluateOnNewDocument(() => {
            window.open = () => null;
        });
        const cdpSession = await page.createCDPSession();
        await cdpSession.send("Network.enable");
        await cdpSession.send("Network.setBlockedURLs", {
            urls: ["ws://*", "wss://*"]
        });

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
        if (blockedResourceHosts.size > 0) {
            console.warn(
                `Scanner blocked unauthorized subresource hosts for ${initialDestination.url.hostname}: ${[...blockedResourceHosts].join(", ")}`
            );
        }
        console.log(`Multi-page scan completed in ${(Date.now() - start) / 1000}s`);
        return allResults;
    } catch (error) {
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
        if (browser) {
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
}