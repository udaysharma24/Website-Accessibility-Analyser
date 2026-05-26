import puppeteer from "puppeteer";
import fs from "fs";
import pkg from "axe-core";
import path from "path";

export default async function accessibilityTest(website) {

    const reportpath = path.resolve("server", "accessibility_report.json");

    // Delete old report if exists
    if (fs.existsSync(reportpath)) {
        try {
            fs.unlinkSync(reportpath);
            console.log(`Deleted stale report file: ${reportpath}`);
        }
        catch (err) {
            console.error(`Error deleting stale report file: ${err}`);
        }
    }

    const { source: axesource } = pkg;

    const browser = await puppeteer.launch({
        args: ["--no-sandbox", "--disable-setuid-sandbox"],
        headless: true
    });

    const page = await browser.newPage();

    const start = Date.now();

    try {

        // =========================================
        // STEP 1 → Open homepage
        // =========================================

        await page.goto(website, {
            waitUntil: "networkidle2",
            timeout: 100000
        });

        // =========================================
        // STEP 2 → Extract internal links
        // =========================================

        const links = await page.evaluate(() => {
            return [...document.querySelectorAll("a")]
                .map(a => a.href)
                .filter(href => href && href.startsWith("http"));
        });

        // =========================================
        // STEP 3 → Filter unique internal links
        // =========================================

        const baseUrl = new URL(website).origin;

        const filteredLinks = [...new Set(
            links.filter(link => link.startsWith(baseUrl))
        )];

        // =========================================
        // STEP 4 → Limit crawl size
        // =========================================

        const MAX_PAGES = 5;

        const pagesToScan = [...new Set([
            website,
            ...filteredLinks
        ])].slice(0, MAX_PAGES);

        console.log("Pages to scan:");
        console.log(pagesToScan);

        // =========================================
        // STEP 5 → Crawl pages sequentially
        // =========================================

        const allResults = [];

        for (const url of pagesToScan) {

            try {

                console.log(`Scanning: ${url}`);

                await page.goto(url, {
                    waitUntil: "networkidle2",
                    timeout: 60000
                });

                // Inject axe-core
                await page.evaluate((source) => {
                    eval(source);
                }, axesource);

                // Run accessibility scan
                const results = await page.evaluate(async () => {
                    return await axe.run();
                });

                // Store only useful data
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

                console.log(
                    `Violations found on ${url}: ${results.violations.length}`
                );

            }
            catch(err) {
                console.error("Accessibility scan failed:", err);
                throw err;
            }
        }

        // =========================================
        // STEP 6 → Save combined report
        // =========================================

        const dir = path.dirname(reportpath);

        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }

        fs.writeFileSync(
            reportpath,
            JSON.stringify(allResults, null, 4)
        );

        const end = Date.now();

        console.log(
            `Multi-page scan completed in ${(end - start) / 1000}s`
        );

        console.log(`Combined report saved at: ${reportpath}`);

    }
    catch (err) {
        console.error("Accessibility scan failed:", err);
    }

    await browser.close();
}