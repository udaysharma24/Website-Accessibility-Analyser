import fs from "fs"
import { GoogleGenAI } from "@google/genai";
console.log("KEY =", process.env.GEMINI_API_KEY?.slice(-10))

const ai= new GoogleGenAI({apiKey: process.env.GEMINI_API_KEY})

export default async function getaccess_fixes(reportpath){
    const report= fs.readFileSync(reportpath, "utf-8")
    console.log(report.length)
    const parsedReport = JSON.parse(report);

    const compactReport = parsedReport.flatMap((pageData) =>
        pageData.violations.map((v) => ({
            page: pageData.page,
            issue: v.help,
            impact: v.impact,
            description: v.description,
            helpUrl: v.helpUrl,
            affectedNodes: v.nodes.slice(0, 3).map((n) => ({
                target: n.target,
                failureSummary: n.failureSummary?.slice(0, 200)
            }))
        }))
    );
    
    let text="[]"
    try{
        const response= await ai.models.generateContent({
            model: "gemini-3.5-flash",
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
                maxOutputTokens: 4000
            }
        });
        text= response.text || "[]"
        text = text.replace(/^```json\s*/, "").replace(/```$/, "").replace(/,\s*([\]}])/g, "$1").replace(/[\u0000-\u0009\u000B\u000C\u000E-\u001F]+/g, "").trim();
        try
        {
            if(fs.existsSync(reportpath)){
                fs.unlinkSync(reportpath); 
                console.log(`Deleted ${reportpath} after inserting into AIAccessibilityFixes file`);
            }
        } 
        catch(err){
            console.error("Error deleting accessibility report:", err);
        }
        return JSON.parse(text)
    }
    catch(err){
        console.error("Could not parse AI Output as JSON:", err, "\nRaw Text is: \n", text)
        try
        {
            if(fs.existsSync(reportpath)){
                fs.unlinkSync(reportpath); 
                console.log(`Deleted ${reportpath} after encountering some issue in AIAccessibilityIssue file`);
            }
        } 
        catch(err){
            console.error("Error deleting accessibility report:", err);
        }
        return []
    }
}
