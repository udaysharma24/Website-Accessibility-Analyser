import { GoogleGenAI } from "@google/genai";
import { MAX_AUDIT_REPORT_BYTES } from "./auditReports.js";

const MAX_RECOMMENDATION_ISSUES = 30;
const MAX_TEXT_LENGTH = 1000;
export const AI_RECOMMENDATION_MODEL = "gemini-3.5-flash";

function truncateText(value, maxLength = MAX_TEXT_LENGTH) {
    return typeof value === "string" ? value.slice(0, maxLength) : "";
}

export default async function getaccess_fixes(report){
    try {
        if (!Array.isArray(report)) {
            throw new Error("The saved accessibility report is invalid.");
        }
        if (Buffer.byteLength(JSON.stringify(report), "utf8") > MAX_AUDIT_REPORT_BYTES) {
            throw new Error("The accessibility report exceeds the AI input size limit.");
        }
        const compactReport = report.flatMap((pageData) =>
            pageData.violations.map((violation) => ({
                page: truncateText(pageData.page, 500),
                issue: truncateText(violation.help),
                impact: truncateText(violation.impact, 50),
                description: truncateText(violation.description),
                helpUrl: truncateText(violation.helpUrl, 1000),
                affectedNodes: violation.nodes.slice(0, 3).map((node) => ({
                    target: Array.isArray(node.target)
                        ? node.target.slice(0, 10).map((target) => truncateText(target, 200))
                        : [],
                    failureSummary: truncateText(node.failureSummary, 200)
                }))
            }))
        ).slice(0, MAX_RECOMMENDATION_ISSUES);
        if (!compactReport.length) {
            return [];
        }
        if (!process.env.GEMINI_API_KEY) {
            throw new Error("GEMINI_API_KEY is not configured.");
        }

        const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
        const response= await ai.models.generateContent({
            model: AI_RECOMMENDATION_MODEL,
            contents: `You are a senior web accessibility expert. Analyze the following accessibility issues detected by axe-core.For each issue:
            - explain the actual problem briefly
            - provide a practical developer fix
            - include HTML/CSS/ARIA suggestions wherever useful
            - keep fixes concise but meaningful
            Return ONLY valid JSON array.
            Required JSON format:
            [
            {
                "issue": "...",
                "fix": "..."
            }
            ]

            Accessibility Report:${JSON.stringify(compactReport)}`,
            config: {
                thinkingConfig: {
                    thinkingBudget: 0
                },
                temperature: 0.2,
                maxOutputTokens: 3000
            }
        });
        let text = response.text || "[]";
        text = text.replace(/^```json\s*/, "").replace(/```$/, "").replace(/,\s*([\]}])/g, "$1").replace(/[\u0000-\u0009\u000B\u000C\u000E-\u001F]+/g, "").trim();
        const fixes = JSON.parse(text);
        if (!Array.isArray(fixes)) {
            throw new Error("AI response was not a JSON array.");
        }
        return fixes;
    } catch (error) {
        console.error("AI accessibility recommendations failed:", error);
        throw new Error("AI accessibility recommendations could not be generated.", { cause: error });
    }
}
