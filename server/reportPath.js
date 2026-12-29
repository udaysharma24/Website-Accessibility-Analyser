import path from "path";
import { fileURLToPath } from "url";

const serverDirectory = path.dirname(fileURLToPath(import.meta.url));

export default function getAuditReportPath(auditId) {
    const normalizedAuditId = String(auditId ?? "");

    if (!/^\d+$/.test(normalizedAuditId)) {
        throw new TypeError("A valid audit ID is required to locate its report.");
    }

    return path.join(serverDirectory, "accessibility_reports", `${normalizedAuditId}.json`);
}
