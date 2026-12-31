"use client";

const SEVERITY_META = {
  critical: {
    label: "Critical",
    text: "#991B1B",
    bg: "#FEF2F2",
    border: "#DC2626",
    bar: "#DC2626",
  },
  serious: {
    label: "Serious",
    text: "#9A3412",
    bg: "#FFF7ED",
    border: "#EA580C",
    bar: "#EA580C",
  },
  moderate: {
    label: "Moderate",
    text: "#854D0E",
    bg: "#FEFCE8",
    border: "#CA8A04",
    bar: "#CA8A04",
  },
  minor: {
    label: "Minor",
    text: "#166534",
    bg: "#F0FDF4",
    border: "#16A34A",
    bar: "#16A34A",
  },
};

const DEFAULT_SEVERITY = {
  label: "Unspecified",
  text: "#334155",
  bg: "#F1F5F9",
  border: "#64748B",
  bar: "#64748B",
};

function getSeverityMeta(impact) {
  const key = typeof impact === "string" ? impact.trim().toLowerCase() : "";
  return SEVERITY_META[key] || { ...DEFAULT_SEVERITY, label: impact ? String(impact) : "Unspecified" };
}

function getAutomatedRating(score) {
  if (score >= 90) {
    return { label: "Strong", color: "#15803D", bg: "#F0FDF4", border: "#86EFAC" };
  }
  if (score >= 75) {
    return { label: "Moderate", color: "#A16207", bg: "#FEFCE8", border: "#FDE047" };
  }
  return { label: "Needs Attention", color: "#B91C1C", bg: "#FEF2F2", border: "#FCA5A5" };
}

function formatFindingRef(index) {
  return `F-${String(index).padStart(3, "0")}`;
}

function formatRecRef(index) {
  return `R-${String(index).padStart(3, "0")}`;
}

function parseRecommendationSegments(text) {
  if (typeof text !== "string" || !text) {
    return [];
  }
  const segments = [];
  const regex = /```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match;
  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      const prose = text.slice(lastIndex, match.index).trim();
      if (prose) {
        segments.push({ type: "text", content: prose });
      }
    }
    segments.push({
      type: "code",
      language: match[1] || "",
      content: match[2].replace(/\n$/, ""),
    });
    lastIndex = regex.lastIndex;
  }
  if (lastIndex < text.length) {
    const tail = text.slice(lastIndex).trim();
    if (tail) {
      segments.push({ type: "text", content: tail });
    }
  }
  return segments;
}

function renderInlineCode(text) {
  if (typeof text !== "string" || !text.includes("`")) {
    return text;
  }
  const parts = text.split(/(`[^`\r\n]+`)/g);
  return parts.map((part, idx) =>
    part.startsWith("`") && part.endsWith("`") && part.length > 2 ? (
      <code
        key={idx}
        className="ia-print-mono rounded px-1 py-0.5 text-[7.5pt]"
        style={{ backgroundColor: "#F1F5F9", color: "#101D36", border: "1px solid #E2E8F0" }}
      >
        {part.slice(1, -1)}
      </code>
    ) : (
      part
    )
  );
}

function findExactFindingRef(issueText, findingsIndex) {
  if (typeof issueText !== "string") return null;
  const normalized = issueText.trim().toLowerCase();
  if (!normalized) return null;
  const match = findingsIndex.find(
    (entry) =>
      entry.idLower === normalized ||
      entry.descriptionLower === normalized
  );
  return match ? match.ref : null;
}

function ScoreGauge({ score, ratingColor }) {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(Number(score)) ? Number(score) : 0));
  const radius = 50;
  const circumference = 2 * Math.PI * radius;
  const strokeDashoffset = circumference * (1 - clamped / 100);

  return (
    <figure className="m-0 flex flex-col items-center">
      <svg
        width="124"
        height="124"
        viewBox="0 0 124 124"
        role="img"
        aria-label={`Automated accessibility score ${clamped} out of 100`}
      >
        <title>Automated Accessibility Score</title>
        <desc>{`Circular indicator showing an automated score of ${clamped} out of 100.`}</desc>
        <circle
          cx="62"
          cy="62"
          r={radius}
          fill="none"
          stroke="#E2E8F0"
          strokeWidth="10"
        />
        <circle
          cx="62"
          cy="62"
          r={radius}
          fill="none"
          stroke={ratingColor}
          strokeWidth="10"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={strokeDashoffset}
          transform="rotate(-90 62 62)"
        />
        <text
          x="62"
          y="60"
          textAnchor="middle"
          fontSize="26"
          fontWeight="800"
          fill="#101D36"
        >
          {clamped}
        </text>
        <text
          x="62"
          y="78"
          textAnchor="middle"
          fontSize="10"
          fontWeight="600"
          fill="#64748B"
        >
          / 100
        </text>
      </svg>
      <figcaption className="mt-1 text-[8pt] font-semibold uppercase tracking-wider text-slate-600">
        Automated Score
      </figcaption>
    </figure>
  );
}

export default function PrintReport({
  url = "",
  auditId = null,
  isAuthenticated = null,
  score = 0,
  critical = 0,
  serious = 0,
  moderate = 0,
  minor = 0,
  audit = [],
  fixesdata = [],
  generatedAt = "",
}) {
  const safeAudit = Array.isArray(audit) ? audit : [];
  const safeFixes = Array.isArray(fixesdata) ? fixesdata : [];
  const numericScore = Number.isFinite(Number(score)) ? Number(score) : 0;
  const totalViolations = critical + serious + moderate + minor;
  const scannedPagesCount = safeAudit.length;
  const rating = getAutomatedRating(numericScore);

  const hasAuditId = auditId !== null && auditId !== undefined && String(auditId).trim() !== "";
  const auditRef = hasAuditId ? `Ref: #${String(auditId).trim()}` : "Audit Report";
  const classificationLabel = isAuthenticated === false
    ? "Demo Report — Guest Session"
    : isAuthenticated === true
      ? "Confidential — Private Account Report"
      : "Confidential Audit Report";

  // Build deterministic finding references across pages without modifying or dropping data.
  const groupedFindings = safeAudit.reduce((acc, pageData) => {
    const violations = Array.isArray(pageData?.violations) ? pageData.violations : [];
    const startNumber = acc.nextNumber;
    const mappedViolations = violations.map((v, vIndex) => ({
      ref: formatFindingRef(startNumber + vIndex),
      id: v?.id || "unspecified-rule",
      impact: v?.impact || "",
      description: v?.description || "",
      helpUrl: typeof v?.helpUrl === "string" ? v.helpUrl : "",
      nodes: Array.isArray(v?.nodes) ? v.nodes : [],
    }));
    acc.groups.push({
      page: typeof pageData?.page === "string" ? pageData.page : "",
      violations: mappedViolations,
    });
    acc.nextNumber = startNumber + mappedViolations.length;
    return acc;
  }, { groups: [], nextNumber: 1 }).groups;

  const findingsIndex = groupedFindings.flatMap((group) =>
    group.violations.map((v) => ({
      ref: v.ref,
      idLower: String(v.id).trim().toLowerCase(),
      descriptionLower: String(v.description).trim().toLowerCase(),
    }))
  );

  const severityRows = [
    { key: "critical", label: "Critical", count: critical, color: SEVERITY_META.critical.bar, text: SEVERITY_META.critical.text },
    { key: "serious", label: "Serious", count: serious, color: SEVERITY_META.serious.bar, text: SEVERITY_META.serious.text },
    { key: "moderate", label: "Moderate", count: moderate, color: SEVERITY_META.moderate.bar, text: SEVERITY_META.moderate.text },
    { key: "minor", label: "Minor", count: minor, color: SEVERITY_META.minor.bar, text: SEVERITY_META.minor.text },
  ];

  const primaryIssuesText = totalViolations === 0
    ? "No automated accessibility violations were detected across the scanned pages during this assessment. Manual testing is still required to evaluate full WCAG conformance."
    : `This automated assessment identified ${totalViolations} ${totalViolations === 1 ? "violation" : "violations"} across ${scannedPagesCount} scanned ${scannedPagesCount === 1 ? "page" : "pages"} (${critical} critical, ${serious} serious, ${moderate} moderate, and ${minor} minor). Prioritize critical and serious findings first, as they represent the highest likelihood of user-facing barriers.`;

  return (
    <article
      className="ia-print-root hidden print:block bg-white text-slate-900"
      aria-label="IntelliAccess Digital Accessibility Audit Report"
    >
      {/* ============================================================
          PAGE 1 — CORPORATE COVER PAGE
         ============================================================ */}
      <header
        className="ia-print-cover flex flex-col justify-between"
        style={{ backgroundColor: "#101D36", color: "#FFFFFF" }}
      >
        {/* Top Royal Blue Accent Rule */}
        <div>
          <div style={{ height: "6mm", backgroundColor: "#1557F5" }} />

          {/* Brand Header Bar */}
          <div className="flex items-start justify-between px-12 pt-10">
            <div className="flex flex-col items-start">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src="/IAlogo_dark.png"
                alt="IntelliAccess"
                width="425"
                height="185"
                style={{ width: "54mm", height: "auto", objectFit: "contain", display: "block" }}
              />
              <p
                className="mt-2 text-[8pt] font-semibold uppercase"
                style={{ letterSpacing: "0.18em", color: "#93C5FD" }}
              >
                Empowering Digital Accessibility
              </p>
              <p className="mt-0.5 text-[8.5pt]" style={{ color: "#CBD5E1" }}>
                Accessibility Intelligence Platform
              </p>
            </div>

            <div className="flex flex-col items-end text-right pt-2">
              <span
                className="inline-block rounded px-2.5 py-1 text-[7.5pt] font-semibold uppercase"
                style={{
                  letterSpacing: "0.1em",
                  backgroundColor: "rgba(21, 87, 245, 0.28)",
                  border: "1px solid rgba(147, 197, 253, 0.45)",
                  color: "#DBEAFE",
                }}
              >
                {classificationLabel}
              </span>
              {hasAuditId && (
                <p
                  className="ia-print-mono mt-2.5 text-[8.5pt]"
                  style={{ color: "#CBD5E1" }}
                >
                  {auditRef}
                </p>
              )}
            </div>
          </div>

          {/* Main Cover Title Block */}
          <div className="px-12 mt-20">
            <div
              style={{
                width: "18mm",
                height: "1.4mm",
                backgroundColor: "#1557F5",
                marginBottom: "6mm",
              }}
            />
            <p
              className="text-[8.5pt] font-semibold uppercase mb-3"
              style={{ letterSpacing: "0.22em", color: "#93C5FD" }}
            >
              Enterprise Accessibility Deliverable
            </p>
            <h1
              className="font-extrabold leading-[1.08]"
              style={{ fontSize: "30pt", color: "#FFFFFF", maxWidth: "165mm" }}
            >
              Digital Accessibility
              <br />
              Audit Report
            </h1>
            <p
              className="mt-4 text-[11.5pt] leading-relaxed"
              style={{ color: "#CBD5E1", maxWidth: "150mm" }}
            >
              Automated assessment, technical findings and AI-assisted remediation
            </p>

            {/* Target URL Card */}
            <div
              className="mt-10 rounded-lg px-5 py-4"
              style={{
                backgroundColor: "rgba(255, 255, 255, 0.06)",
                borderLeft: "4px solid #1557F5",
                borderTop: "1px solid rgba(255,255,255,0.12)",
                borderRight: "1px solid rgba(255,255,255,0.12)",
                borderBottom: "1px solid rgba(255,255,255,0.12)",
              }}
            >
              <p
                className="text-[7.5pt] font-semibold uppercase"
                style={{ letterSpacing: "0.14em", color: "#93C5FD" }}
              >
                Audited Website
              </p>
              <p
                className="ia-wrap-anywhere ia-print-mono mt-1.5 font-semibold"
                style={{ fontSize: "11.5pt", color: "#FFFFFF", lineHeight: 1.4 }}
              >
                {url || "N/A"}
              </p>
            </div>
          </div>
        </div>

        {/* Bottom Summary Metrics & Footer Strip */}
        <div>
          <div className="px-12 pb-8">
            <div className="grid grid-cols-3 gap-4">
              <div
                className="rounded-lg p-4"
                style={{ backgroundColor: "#FFFFFF", color: "#101D36" }}
              >
                <p
                  className="text-[7pt] font-semibold uppercase"
                  style={{ letterSpacing: "0.1em", color: "#64748B" }}
                >
                  Accessibility Score
                </p>
                <p
                  className="mt-2 font-extrabold leading-none"
                  style={{ fontSize: "24pt", color: "#1557F5" }}
                >
                  {numericScore}
                  <span style={{ fontSize: "11pt", color: "#64748B", fontWeight: 600 }}> / 100</span>
                </p>
              </div>

              <div
                className="rounded-lg p-4"
                style={{ backgroundColor: "#FFFFFF", color: "#101D36" }}
              >
                <p
                  className="text-[7pt] font-semibold uppercase"
                  style={{ letterSpacing: "0.1em", color: "#64748B" }}
                >
                  Detected Violations
                </p>
                <p
                  className="mt-2 font-extrabold leading-none"
                  style={{ fontSize: "24pt", color: "#101D36" }}
                >
                  {totalViolations}
                </p>
              </div>

              <div
                className="rounded-lg p-4"
                style={{ backgroundColor: "#FFFFFF", color: "#101D36" }}
              >
                <p
                  className="text-[7pt] font-semibold uppercase"
                  style={{ letterSpacing: "0.1em", color: "#64748B" }}
                >
                  Automated Rating
                </p>
                <p
                  className="mt-2 font-bold leading-tight"
                  style={{ fontSize: "14pt", color: rating.color }}
                >
                  {rating.label}
                </p>
                <p className="mt-1 text-[7pt]" style={{ color: "#64748B" }}>
                  Automated only — not certification
                </p>
              </div>
            </div>

            {/* Metadata Row */}
            <dl
              className="mt-6 grid grid-cols-3 gap-4 pt-5"
              style={{ borderTop: "1px solid rgba(255,255,255,0.16)" }}
            >
              <div>
                <dt className="text-[7pt] uppercase" style={{ letterSpacing: "0.12em", color: "#93C5FD" }}>
                  Report Generated
                </dt>
                <dd className="mt-1 text-[8.5pt]" style={{ color: "#F1F5F9" }}>
                  {generatedAt || "Not recorded"}
                </dd>
              </div>
              <div>
                <dt className="text-[7pt] uppercase" style={{ letterSpacing: "0.12em", color: "#93C5FD" }}>
                  Scanned Pages
                </dt>
                <dd className="mt-1 text-[8.5pt]" style={{ color: "#F1F5F9" }}>
                  {scannedPagesCount} {scannedPagesCount === 1 ? "page" : "pages"}
                </dd>
              </div>
              <div>
                <dt className="text-[7pt] uppercase" style={{ letterSpacing: "0.12em", color: "#93C5FD" }}>
                  Prepared By
                </dt>
                <dd className="mt-1 text-[8.5pt]" style={{ color: "#F1F5F9" }}>
                  IntelliAccess Platform
                </dd>
              </div>
            </dl>
          </div>

          <div
            className="flex items-center justify-between px-12 py-4 text-[7.5pt]"
            style={{
              backgroundColor: "#0B1528",
              borderTop: "1px solid rgba(255,255,255,0.1)",
              color: "#94A3B8",
            }}
          >
            <span>https://intelliaccess.vercel.app</span>
            <span>intelliaccess.official@gmail.com</span>
          </div>
        </div>
      </header>

      {/* ============================================================
          SECTION 1 — EXECUTIVE SUMMARY
         ============================================================ */}
      <section className="mb-7" aria-labelledby="exec-summary-heading">
        <div
          className="ia-avoid-break ia-keep-with-next mb-4 flex items-end justify-between gap-4 pb-2"
          style={{ borderBottom: "2px solid #101D36" }}
        >
          <div>
            <p
              className="text-[7.5pt] font-semibold uppercase"
              style={{ letterSpacing: "0.14em", color: "#1557F5" }}
            >
              Section 01
            </p>
            <h2
              id="exec-summary-heading"
              className="mt-0.5 font-bold"
              style={{ fontSize: "15.5pt", color: "#101D36" }}
            >
              Executive Summary
            </h2>
          </div>
          <p className="ia-print-mono shrink-0 text-right text-[7pt] text-slate-500">
            {hasAuditId ? `${auditRef}  ·  ` : ""}{classificationLabel}
          </p>
        </div>

        <p className="mb-4 text-[9.5pt] leading-relaxed text-slate-700">
          {primaryIssuesText}
        </p>

        {/* Score + Distribution Card */}
        <div
          className="ia-avoid-break mb-4 grid grid-cols-12 gap-5 rounded-lg p-5"
          style={{ backgroundColor: "#F1F5F9", border: "1px solid #CBD5E1" }}
        >
          <div className="col-span-4 flex flex-col items-center justify-center border-r border-slate-300 pr-4">
            <ScoreGauge score={numericScore} ratingColor={rating.color} />
            <span
              className="mt-2 inline-block rounded px-2.5 py-0.5 text-[7.5pt] font-bold uppercase"
              style={{
                color: rating.color,
                backgroundColor: rating.bg,
                border: `1px solid ${rating.border}`,
              }}
            >
              {rating.label}
            </span>
          </div>

          <div className="col-span-8 flex flex-col justify-center">
            <div className="mb-3 flex items-baseline justify-between">
              <h3 className="text-[10pt] font-bold" style={{ color: "#101D36" }}>
                Severity Distribution
              </h3>
              <span className="text-[8.5pt] font-semibold text-slate-600">
                Total: {totalViolations} {totalViolations === 1 ? "violation" : "violations"}
              </span>
            </div>

            <div className="space-y-2.5">
              {severityRows.map((row) => {
                const percent = totalViolations > 0
                  ? Math.round((row.count / totalViolations) * 100)
                  : 0;
                return (
                  <div key={row.key}>
                    <div className="mb-1 flex items-center justify-between text-[8.5pt]">
                      <span className="font-semibold" style={{ color: row.text }}>
                        {row.label}
                      </span>
                      <span className="ia-print-mono text-[8pt] text-slate-700">
                        {row.count}
                        {totalViolations > 0 ? ` (${percent}%)` : ""}
                      </span>
                    </div>
                    <div
                      className="h-2.5 w-full overflow-hidden rounded"
                      style={{ backgroundColor: "#E2E8F0", border: "1px solid #CBD5E1" }}
                      role="img"
                      aria-label={`${row.label}: ${row.count} violations${totalViolations > 0 ? `, ${percent}% of detected violations` : ""}`}
                    >
                      <div
                        style={{
                          width: `${percent}%`,
                          height: "100%",
                          backgroundColor: row.color,
                        }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        {/* Assessment Scope & Methodology */}
        <div className="ia-avoid-break grid grid-cols-2 gap-4">
          <div className="rounded-lg border border-slate-300 bg-white p-4">
            <h3 className="mb-2 text-[9.5pt] font-bold" style={{ color: "#101D36" }}>
              Assessment Scope
            </h3>
            <dl className="space-y-1.5 text-[8.5pt]">
              <div className="flex flex-col gap-0.5 border-b border-slate-100 pb-1.5">
                <dt className="text-[7.5pt] font-semibold uppercase tracking-wide text-slate-500">Target URL</dt>
                <dd className="ia-wrap-anywhere ia-print-mono text-[8pt] font-medium text-slate-900">
                  {url || "N/A"}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-slate-600">Pages Scanned</dt>
                <dd className="font-semibold text-slate-900">{scannedPagesCount}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-slate-600">Audit Reference</dt>
                <dd className="ia-print-mono font-medium text-slate-900">
                  {hasAuditId ? `#${String(auditId).trim()}` : "Not assigned"}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-slate-600">Report Classification</dt>
                <dd className="font-medium text-slate-900 text-right">{classificationLabel}</dd>
              </div>
            </dl>
          </div>

          <div className="rounded-lg border border-slate-300 bg-white p-4">
            <h3 className="mb-2 text-[9.5pt] font-bold" style={{ color: "#101D36" }}>
              Methodology
            </h3>
            <ul className="list-disc space-y-1 pl-4 text-[8.5pt] text-slate-700">
              <li>Automated browser rendering and page capture using <strong>Puppeteer</strong>.</li>
              <li>Programmatic accessibility rule evaluation using <strong>Axe-core</strong>.</li>
              <li>Optional <strong>AI-assisted remediation</strong> suggestions derived from observed findings.</li>
            </ul>
          </div>
        </div>

        {/* Limitations Note */}
        <div
          className="ia-avoid-break mt-4 rounded-lg px-4 py-3 text-[8pt] leading-relaxed"
          style={{
            backgroundColor: "#F8FAFC",
            borderLeft: "3px solid #1557F5",
            borderTop: "1px solid #CBD5E1",
            borderRight: "1px solid #CBD5E1",
            borderBottom: "1px solid #CBD5E1",
            color: "#334155",
          }}
        >
          <strong style={{ color: "#101D36" }}>Automated Testing Limitations:</strong>{" "}
          The score and rating above reflect automated rule evaluation only and do not represent
          verified WCAG conformance, legal certification, or complete accessibility compliance.
          Keyboard workflows, screen-reader announcements, cognitive clarity, media captions, and
          contextual image descriptions require manual review by accessibility specialists.
        </div>
      </section>

      {/* ============================================================
          SECTION 2 — DETAILED TECHNICAL FINDINGS
         ============================================================ */}
      <section className="ia-page-break-before mb-5" aria-labelledby="findings-heading">
        <div
          className="ia-avoid-break ia-keep-with-next mb-3 flex items-end justify-between gap-4 pb-1.5"
          style={{ borderBottom: "2px solid #101D36" }}
        >
          <div>
            <p
              className="text-[7.5pt] font-semibold uppercase"
              style={{ letterSpacing: "0.14em", color: "#1557F5" }}
            >
              Section 02
            </p>
            <h2
              id="findings-heading"
              className="mt-0.5 font-bold"
              style={{ fontSize: "15.5pt", color: "#101D36" }}
            >
              Detailed Technical Findings
            </h2>
            <p className="mt-0.5 text-[8pt] text-slate-600">
              Observed accessibility evidence grouped by scanned page. All HTML snippets are escaped and rendered as inert text.
            </p>
          </div>
          {hasAuditId && (
            <p className="ia-print-mono shrink-0 text-[7pt] text-slate-500">{auditRef}</p>
          )}
        </div>

        {groupedFindings.length === 0 || totalViolations === 0 ? (
          <div
            className="ia-avoid-break rounded-lg p-5 text-[9pt]"
            style={{ backgroundColor: "#F0FDF4", border: "1px solid #86EFAC", color: "#166534" }}
          >
            <p className="font-bold">No automated violations detected</p>
            <p className="mt-1 text-[8.5pt]">
              Across {scannedPagesCount} scanned {scannedPagesCount === 1 ? "page" : "pages"}, Axe-core reported zero automated violations.
              Continue with manual accessibility verification before claiming conformance.
            </p>
          </div>
        ) : (
          <div className="space-y-6">
            {groupedFindings.map((group, groupIndex) => (
              <div key={`${group.page}-${groupIndex}`}>
                {/* Page Group Header */}
                <div
                  className="ia-keep-with-next mb-3 flex items-start justify-between gap-4 rounded-md px-3.5 py-2.5"
                  style={{
                    backgroundColor: "#101D36",
                    color: "#FFFFFF",
                  }}
                >
                  <div className="min-w-0">
                    <p
                      className="text-[7pt] font-semibold uppercase"
                      style={{ letterSpacing: "0.12em", color: "#93C5FD" }}
                    >
                      Scanned Page {groupIndex + 1} of {groupedFindings.length}
                    </p>
                    <p className="ia-wrap-anywhere ia-print-mono mt-0.5 text-[8.5pt] font-semibold text-white">
                      {group.page}
                    </p>
                  </div>
                  <span
                    className="shrink-0 rounded px-2 py-0.5 text-[7.5pt] font-semibold"
                    style={{
                      backgroundColor: "rgba(21, 87, 245, 0.35)",
                      color: "#DBEAFE",
                      border: "1px solid rgba(147, 197, 253, 0.4)",
                    }}
                  >
                    {group.violations.length} {group.violations.length === 1 ? "finding" : "findings"}
                  </span>
                </div>

                {group.violations.length === 0 ? (
                  <p className="ia-avoid-break rounded border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-[8.5pt] text-slate-700">
                    No automated violations detected on this page.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {group.violations.map((finding) => {
                      const sev = getSeverityMeta(finding.impact);
                      const isLongFinding = finding.nodes.length > 2
                        || finding.nodes.some((n) => String(n?.html || "").length > 450);

                      return (
                        <article
                          key={finding.ref}
                          className={`rounded-lg border border-slate-300 bg-white ${isLongFinding ? "" : "ia-avoid-break"}`}
                          style={{ borderLeft: `4px solid ${sev.border}` }}
                        >
                          {/* Finding Header */}
                          <div
                            className="ia-avoid-break ia-keep-with-next flex flex-wrap items-center justify-between gap-2 px-3 py-1.5"
                            style={{ backgroundColor: "#F8FAFC", borderBottom: "1px solid #E2E8F0" }}
                          >
                            <div className="flex flex-wrap items-center gap-2">
                              <span
                                className="ia-print-mono rounded px-1.5 py-0.5 text-[7.5pt] font-bold"
                                style={{ backgroundColor: "#101D36", color: "#FFFFFF" }}
                              >
                                {finding.ref}
                              </span>
                              <span
                                className="ia-print-mono text-[8.5pt] font-bold"
                                style={{ color: "#101D36" }}
                              >
                                {finding.id}
                              </span>
                            </div>

                            <span
                              className="inline-block rounded px-2 py-0.5 text-[7.5pt] font-bold uppercase"
                              style={{
                                color: sev.text,
                                backgroundColor: sev.bg,
                                border: `1px solid ${sev.border}`,
                              }}
                            >
                              Severity: {sev.label}
                            </span>
                          </div>

                          {/* Finding Body */}
                          <div className="px-3 py-2 space-y-1.5 text-[8pt]">
                            <p className="text-slate-800 leading-relaxed">
                              {finding.description || "No description provided by rule engine."}
                            </p>

                            <dl className="grid grid-cols-1 gap-1.5 text-[8pt]">
                              <div>
                                <dt className="inline font-semibold text-slate-700">Affected page: </dt>
                                <dd className="ia-wrap-anywhere ia-print-mono inline text-slate-700">
                                  {group.page}
                                </dd>
                              </div>
                              {finding.helpUrl && (
                                <div>
                                  <dt className="inline font-semibold text-slate-700">Rule reference: </dt>
                                  <dd className="ia-wrap-anywhere ia-print-mono inline">
                                    <a href={finding.helpUrl} target="_blank" rel="noopener noreferrer">
                                      {finding.helpUrl}
                                    </a>
                                  </dd>
                                </div>
                              )}
                            </dl>

                            {finding.nodes.length > 0 && (
                              <div className="space-y-2 pt-1">
                                <p className="text-[7.5pt] font-bold uppercase tracking-wider text-slate-600">
                                  Observed Evidence ({finding.nodes.length} {finding.nodes.length === 1 ? "element" : "elements"})
                                </p>
                                {finding.nodes.map((node, nodeIdx) => (
                                  <div
                                    key={`${finding.ref}-node-${nodeIdx}`}
                                    className="ia-avoid-break rounded-md p-2.5 space-y-1.5"
                                    style={{ backgroundColor: "#F1F5F9", border: "1px solid #CBD5E1" }}
                                  >
                                    {Array.isArray(node?.target) && node.target.length > 0 && (
                                      <div className="text-[7.5pt]">
                                        <span className="font-semibold text-slate-700">CSS Selector: </span>
                                        <code className="ia-print-mono ia-wrap-anywhere text-slate-900">
                                          {node.target.join(", ")}
                                        </code>
                                      </div>
                                    )}
                                    {node?.html && (
                                      <div>
                                        <p className="mb-0.5 text-[7pt] font-semibold uppercase tracking-wide text-slate-600">
                                          HTML Evidence
                                        </p>
                                        <pre
                                          className="ia-print-mono ia-code-block m-0 rounded px-2 py-1.5 text-[7.5pt] text-slate-900"
                                          style={{ backgroundColor: "#FFFFFF", border: "1px solid #CBD5E1" }}
                                        >
                                          <code>{node.html}</code>
                                        </pre>
                                      </div>
                                    )}
                                    {node?.failureSummary && (
                                      <p className="ia-wrap-anywhere text-[7.5pt] leading-snug text-slate-700">
                                        <strong className="text-slate-900">Failure Summary:</strong>{" "}
                                        {node.failureSummary}
                                      </p>
                                    )}
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* ============================================================
          SECTION 3 — AI-ASSISTED REMEDIATION
         ============================================================ */}
      <section className={`${totalViolations > 0 ? "ia-page-break-before" : ""} mb-5`} aria-labelledby="ai-remediation-heading">
        <div
          className="ia-avoid-break ia-keep-with-next mb-3 flex items-end justify-between gap-4 pb-1.5"
          style={{ borderBottom: "2px solid #101D36" }}
        >
          <div>
            <p
              className="text-[7.5pt] font-semibold uppercase"
              style={{ letterSpacing: "0.14em", color: "#1557F5" }}
            >
              Section 03
            </p>
            <h2
              id="ai-remediation-heading"
              className="mt-0.5 font-bold"
              style={{ fontSize: "15.5pt", color: "#101D36" }}
            >
              AI-Assisted Remediation Recommendations
            </h2>
          </div>
          {hasAuditId && (
            <p className="ia-print-mono shrink-0 text-[7pt] text-slate-500">{auditRef}</p>
          )}
        </div>

        {/* Disclaimer */}
        <div
          className="ia-avoid-break mb-3 rounded-lg px-3.5 py-2.5 text-[7.75pt] leading-snug"
          style={{
            backgroundColor: "#EFF6FF",
            border: "1px solid #BFDBFE",
            borderLeft: "3px solid #1557F5",
            color: "#1E3A8A",
          }}
        >
          <strong>Important Notice:</strong> Recommendations in this section are AI-generated guidance
          based on observed automated findings. They are distinct from factual scan evidence and
          require engineering review, accessibility validation, and testing in your target environment
          prior to production deployment.
        </div>

        {safeFixes.length === 0 ? (
          <p className="ia-avoid-break rounded-lg border border-slate-300 bg-slate-50 p-4 text-[8.5pt] text-slate-700">
            No AI remediation recommendations were required for this audit.
          </p>
        ) : (
          <div className="space-y-3">
            {safeFixes.map((fix, idx) => {
              const recRef = formatRecRef(idx + 1);
              const linkedFinding = findExactFindingRef(fix?.issue, findingsIndex);
              const segments = parseRecommendationSegments(fix?.fix);
              const isLongRec = String(fix?.fix || "").length > 900;

              return (
                <article
                  key={recRef}
                  className={`rounded-lg border border-slate-300 bg-white ${isLongRec ? "" : "ia-avoid-break"}`}
                  style={{ borderLeft: "4px solid #1557F5" }}
                >
                  <div
                    className="ia-avoid-break ia-keep-with-next flex flex-wrap items-center justify-between gap-2 px-3.5 py-2"
                    style={{ backgroundColor: "#F8FAFC", borderBottom: "1px solid #E2E8F0" }}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className="ia-print-mono rounded px-1.5 py-0.5 text-[7.5pt] font-bold"
                        style={{ backgroundColor: "#1557F5", color: "#FFFFFF" }}
                      >
                        {recRef}
                      </span>
                      <span className="text-[7.5pt] font-semibold uppercase tracking-wide text-slate-600">
                        AI-Generated Recommendation
                      </span>
                    </div>
                    {linkedFinding && (
                      <span
                        className="ia-print-mono rounded px-2 py-0.5 text-[7.5pt] font-semibold"
                        style={{ backgroundColor: "#F1F5F9", color: "#101D36", border: "1px solid #CBD5E1" }}
                      >
                        Related: {linkedFinding}
                      </span>
                    )}
                  </div>

                  <div className="px-3 py-2 space-y-1.5 text-[8pt]">
                    <div>
                      <h3 className="text-[7pt] font-bold uppercase tracking-wider text-slate-600">
                        Accessibility Issue
                      </h3>
                      <p className="ia-wrap-anywhere mt-0.5 font-semibold" style={{ color: "#101D36" }}>
                        {fix?.issue || "Unspecified issue"}
                      </p>
                    </div>

                    <div>
                      <h3 className="text-[7pt] font-bold uppercase tracking-wider" style={{ color: "#166534" }}>
                        Recommended Solution
                      </h3>
                      <div className="mt-1 space-y-1.5">
                        {segments.length === 0 ? (
                          <p className="text-slate-700">{renderInlineCode(fix?.fix || "")}</p>
                        ) : (
                          segments.map((seg, segIdx) =>
                            seg.type === "code" ? (
                              <pre
                                key={segIdx}
                                className="ia-print-mono ia-code-block ia-avoid-break m-0 rounded-md px-2.5 py-1.5 text-[7.25pt] text-slate-100"
                                style={{ backgroundColor: "#101D36", border: "1px solid #1E293B" }}
                              >
                                <code>{seg.content}</code>
                              </pre>
                            ) : (
                              <p
                                key={segIdx}
                                className="ia-wrap-anywhere whitespace-pre-line leading-relaxed text-slate-800"
                              >
                                {renderInlineCode(seg.content)}
                              </p>
                            )
                          )
                        )}
                      </div>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* ============================================================
          SECTION 4 — REMEDIATION ROADMAP & BRANDED CLOSING
         ============================================================ */}
      <section className="ia-avoid-break" aria-labelledby="roadmap-heading">
        <div
          className="ia-avoid-break ia-keep-with-next mb-2.5 flex items-end justify-between gap-4 pb-1.5"
          style={{ borderBottom: "2px solid #101D36" }}
        >
          <div>
            <p
              className="text-[7pt] font-semibold uppercase"
              style={{ letterSpacing: "0.14em", color: "#1557F5" }}
            >
              Section 04
            </p>
            <h2
              id="roadmap-heading"
              className="mt-0.5 font-bold"
              style={{ fontSize: "13pt", color: "#101D36" }}
            >
              Recommended Next Steps
            </h2>
          </div>
          {hasAuditId && (
            <p className="ia-print-mono shrink-0 text-[7pt] text-slate-500">{auditRef}</p>
          )}
        </div>

        <ol className="mb-3 list-decimal space-y-1 pl-5 text-[8pt] leading-snug text-slate-700">
          <li><strong>Review Findings:</strong> Examine each observed violation and affected element in Section 02 with engineering and design owners.</li>
          <li><strong>Prioritize Remediation:</strong> Address critical and serious issues first, focusing on barriers affecting core user journeys.</li>
          <li><strong>Implement &amp; Validate Fixes:</strong> Review any AI-assisted guidance in Section 03, adapt changes to your codebase, and verify expected behavior.</li>
          <li><strong>Combine Automated &amp; Manual Testing:</strong> Pair automated checks with keyboard navigation, screen-reader, contrast, and usability testing.</li>
          <li><strong>Rerun IntelliAccess Audit:</strong> Rescan the authorized website after deployment to measure progress against this baseline.</li>
        </ol>

        <p className="mb-3.5 text-[7.75pt] leading-snug text-slate-600">
          Automated accessibility testing cannot establish complete WCAG conformance on its own.
          Organizations seeking formal conformance assertions should supplement automated scans with
          comprehensive manual audits performed by qualified accessibility specialists.
        </p>

        {/* Branded Closing Block */}
        <footer
          className="flex flex-wrap items-center justify-between gap-4 rounded-lg px-5 py-3.5"
          style={{
            backgroundColor: "#FFFFFF",
            border: "1px solid #CBD5E1",
            borderTop: "3px solid #101D36",
          }}
        >
          <div className="flex items-center gap-4">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src="/IAlogo.png"
              alt="IntelliAccess"
              width="407"
              height="166"
              style={{ width: "36mm", height: "auto", objectFit: "contain", display: "block" }}
            />
            <div style={{ borderLeft: "1px solid #CBD5E1", paddingLeft: "12px" }}>
              <p className="text-[9.5pt] font-bold" style={{ color: "#101D36" }}>
                IntelliAccess
              </p>
              <p className="text-[7.5pt] font-semibold" style={{ color: "#1557F5" }}>
                Empowering Digital Accessibility
              </p>
              <p className="text-[7.5pt] text-slate-600">
                Accessibility Intelligence Platform
              </p>
            </div>
          </div>

          <div className="text-right text-[8pt] text-slate-700 space-y-0.5">
            <p>
              <strong style={{ color: "#101D36" }}>Website:</strong>{" "}
              <a href="https://intelliaccess.vercel.app">https://intelliaccess.vercel.app</a>
            </p>
            <p>
              <strong style={{ color: "#101D36" }}>Support:</strong>{" "}
              <a href="mailto:intelliaccess.official@gmail.com">intelliaccess.official@gmail.com</a>
            </p>
          </div>
        </footer>
      </section>
    </article>
  );
}
