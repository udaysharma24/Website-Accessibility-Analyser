import puppeteer from "puppeteer";
import pkg from "axe-core";
import {
    createBrowserRequestHandler,
    createScannerLaunchOptions,
    resolvePublicDestination
} from "./urlSecurity.js";

export default async function accessibilityTest(website) {
    if (typeof website !== "string") {
        throw new TypeError("A website URL is required.");
    }

    const launchOptions = createScannerLaunchOptions();
    const initialDestination = await resolvePublicDestination(website);
    const initialUrl = initialDestination.url.href;

    const { source: axesource } = pkg;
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

    let browser;
    let scanError;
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
        page.on("request", createBrowserRequestHandler());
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

        const links = await withinTimeLimit(page.evaluate(() => {
            return [...document.querySelectorAll("a")]
                .map(a => a.href)
                .filter(href => href && href.startsWith("http"));
        }));

        const baseOrigin = initialDestination.url.origin;
        const filteredLinks = [];
        for (const link of links) {
            try {
                const destination = await withinTimeLimit(resolvePublicDestination(link));
                if (destination.url.origin === baseOrigin) {
                    filteredLinks.push(destination.url.href);
                }
            } catch (error) {
                console.warn(
                    "Skipping an unsafe or unresolved discovered scan link:",
                    error.code || "URL_VALIDATION_FAILED"
                );
            }
        }
        const pagesToScan = [...new Set([initialUrl, ...filteredLinks])].slice(0, 5);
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
        console.log(`Multi-page scan completed in ${(Date.now() - start) / 1000}s`);
        return allResults;
    } catch (error) {
        scanError = error;
        console.error("Accessibility scan failed:", error);
        throw error;
    } finally {
        if (browser) {
            let closeTimer;
            try {
                await Promise.race([
                    browser.close(),
                    new Promise((resolve, reject) => {
                        closeTimer = setTimeout(
                            () => reject(new Error("Puppeteer browser shutdown timed out.")),
                            5000
                        );
                    })
                ]);
            } catch (closeError) {
                const browserProcess = browser.process();
                if (browserProcess && !browserProcess.killed) {
                    browserProcess.kill();
                }
                console.error("Failed to close Puppeteer browser:", closeError);
                if (!scanError) {
                    throw closeError;
                }
            } finally {
                clearTimeout(closeTimer);
            }
        }
    }
}