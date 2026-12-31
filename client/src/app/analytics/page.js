"use client"
import { Suspense } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Doughnut } from "react-chartjs-2";
import { Chart as ChartJS, ArcElement, Tooltip, Legend } from "chart.js";
import { Poppins } from "next/font/google";
import Image from "next/image";
import { Lightbulb, AlertTriangle, Sparkles, LogOutIcon, RefreshCw, ShieldAlert, ArrowLeft } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from 'next/navigation';
import PrintReport from "@/components/PrintReport";
import AdminDashboardLink from "@/components/AdminDashboardLink";
import { API_URL, clearAccountClientState, fetchJson, formatRetryDuration, performLogout } from "@/lib/api";

const poppins = Poppins({
  subsets: ['latin'],
  weight: ['400']
});

ChartJS.register(ArcElement, Tooltip, Legend);

function AnalyticsContent() {
  const [critical, setcritical] = useState(0);
  const [serious, setserious] = useState(0);
  const [moderate, setmoderate] = useState(0);
  const [minor, setminor] = useState(0);
  const chartdata = {
    labels: ['Critical', 'Serious', 'Moderate', 'Minor'],
    datasets: [
      {
        data: [critical, serious, moderate, minor],
        backgroundColor: ['#FF4E42', '#FFA400', '#FFFF2E', '#0CCE6B'],
        borderWidth: 1
      }
    ]
  };
  const chartoptions = {
    cutout: '37%',
    elements: { arc: { radius: '20%' } },
    responsive: true,
    plugins: {
      legend: { position: 'bottom' }
    }
  };
  const [audit, setaudit] = useState(null);
  const [loading, setloading] = useState(true);
  const [reportStatus, setReportStatus] = useState("idle");
  const [aiStatus, setAiStatus] = useState("idle");
  const [retryingAi, setRetryingAi] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [score, setscore] = useState(0);
  const [fixesdata, setfixesdata] = useState(null);
  const [errorMessage, setErrorMessage] = useState("");
  const [errorCode, setErrorCode] = useState("");
  const [errorStatus, setErrorStatus] = useState(null);
  const [errorCooldownSeconds, setErrorCooldownSeconds] = useState(0);
  const [errorAction, setErrorAction] = useState({ href: "/url_input", label: "Start a new audit" });
  const [warningMessage, setWarningMessage] = useState("");
  const lastAuditKey = useRef("");
  const router = useRouter();
  const searchParams = useSearchParams();
  const [url, seturl] = useState("");
  const [auditId, setAuditId] = useState("");
  const [isAuthenticated, setIsAuthenticated] = useState(null);
  const [generatedAt, setGeneratedAt] = useState("");
  const [loggingOut, setLoggingOut] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setGeneratedAt(
        new Intl.DateTimeFormat(undefined, {
          year: "numeric",
          month: "long",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          timeZoneName: "short"
        }).format(new Date())
      );
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    let active = true;
    fetchJson(`${API_URL}/urlinput`, { credentials: "include", cache: "no-store" })
      .then((session) => {
        if (active) setIsAuthenticated(session?.authenticated === true);
      })
      .catch(() => {
        if (active) setIsAuthenticated(null);
      });
    return () => {
      active = false;
    };
  }, []);

  async function handlelogout() {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await performLogout();
      setaudit(null);
      setfixesdata(null);
      setReportStatus("idle");
      setAiStatus("idle");
      router.replace("/login");
    } catch (error) {
      console.error("Logout request failed:", error);
      window.alert(error?.message || "Sign-out could not be completed. Please try again.");
    } finally {
      setLoggingOut(false);
    }
  }

  async function handleRetryAi() {
    const audit_id_param = searchParams.get('audit_id');
    const urlParam = searchParams.get('url');
    if (retryingAi || !audit_id_param || reportStatus !== "ready") return;
    setRetryingAi(true);
    setAiStatus("loading");
    setWarningMessage("");
    try {
      const recommendations = await fetchJson(`${API_URL}/analytics/recommendations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ audit_id: audit_id_param }),
        credentials: "include"
      });
      const fixes = Array.isArray(recommendations?.fixes) ? recommendations.fixes : null;
      if (!fixes) {
        throw new Error("AI recommendations returned an invalid response.");
      }
      setfixesdata(fixes);
      setAiStatus("ready");
      if (Array.isArray(recommendations?.warnings) && recommendations.warnings.length > 0) {
        setWarningMessage(recommendations.warnings.join(" "));
      }
      if (urlParam && sessionStorage.getItem("auditId") === audit_id_param) {
        sessionStorage.setItem("auditFixes", JSON.stringify(fixes));
      }
    } catch (error) {
      console.warn("AI recommendations retry failed:", error);
      setAiStatus("error");
      setWarningMessage("Accessibility results are available, but AI recommendations could not be loaded.");
    } finally {
      setRetryingAi(false);
    }
  }

  useEffect(() => {
    const urlParam = searchParams.get('url');
    const audit_id_param = searchParams.get('audit_id');
    const auditKey = `${urlParam || ""}|${audit_id_param || ""}|${retryNonce}`;
    if (lastAuditKey.current === auditKey) return;
    lastAuditKey.current = auditKey;

    async function fullAuditFlow() {
      let prev1 = 0;
      let prev2 = 0;
      let prev3 = 0;
      let prev4 = 0;
      let totalScore = 0;
      const savedurl = sessionStorage.getItem("auditurl");
      const savedAuditId = sessionStorage.getItem("auditId");
      const savedScore = sessionStorage.getItem("auditScore");
      const savedCounts = sessionStorage.getItem("auditCounts");
      const savedAudit = sessionStorage.getItem("auditTable");
      const savedFixes = sessionStorage.getItem("auditFixes");

      setloading(true);
      setReportStatus("loading");
      setAiStatus("idle");
      setaudit(null);
      setfixesdata(null);
      setscore(0);
      setcritical(0);
      setserious(0);
      setmoderate(0);
      setminor(0);
      setErrorMessage("");
      setErrorCode("");
      setErrorStatus(null);
      setErrorCooldownSeconds(0);
      setWarningMessage("");
      setErrorAction({ href: "/url_input", label: "Start a new audit" });

      try {
        if (!urlParam || !audit_id_param) {
          throw new Error("The audit URL or audit ID is missing. Return to the URL form and submit the site again.");
        }

        seturl(urlParam);
        setAuditId(audit_id_param);

        if (savedScore && savedCounts && savedAudit && savedFixes !== null && savedurl === urlParam && savedAuditId === audit_id_param) {
          await fetchJson(`${API_URL}/audit_access?${new URLSearchParams({ audit_id: audit_id_param })}`, {
            credentials: "include"
          });
          let parsedAudit = null;
          let parsedFixes = null;
          try {
            parsedAudit = JSON.parse(savedAudit);
            parsedFixes = JSON.parse(savedFixes);
          } catch {
            parsedAudit = null;
            parsedFixes = null;
          }
          if (Array.isArray(parsedAudit) && Array.isArray(parsedFixes)) {
            const counts = JSON.parse(savedCounts);
            setscore(Number(savedScore));
            seturl(savedurl);
            setcritical(counts.critical);
            setserious(counts.serious);
            setmoderate(counts.moderate);
            setminor(counts.minor);
            setaudit(parsedAudit);
            setfixesdata(parsedFixes);
            setReportStatus("ready");
            setAiStatus("ready");
            return;
          }
        }

        await fetchJson(`${API_URL}/analytics_back`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ audit_id: audit_id_param }),
          credentials: "include"
        });

        await fetchJson(`${API_URL}/analytics`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: urlParam, audit_id: audit_id_param }),
          credentials: "include"
        });

        const data2 = await fetchJson(
          `${API_URL}/analytics_data?${new URLSearchParams({ url: urlParam, audit_id: audit_id_param })}`,
          { credentials: "include" }
        );
        if (!Array.isArray(data2.audit)) {
          throw new Error("The backend did not return audit results.");
        }

        const groupedAudit = data2.audit;
        setcritical(0);
        setserious(0);
        setmoderate(0);
        setminor(0);
        setaudit(groupedAudit);
        setReportStatus("ready");
        groupedAudit.forEach((pageData) => {
          let pagePenalty = 0;
          pageData.violations.forEach((violation) => {
            if (violation.impact === "critical") {
              pagePenalty += 0.8;
              prev1++;
            } else if (violation.impact === "serious") {
              pagePenalty += 0.4;
              prev2++;
            } else if (violation.impact === "moderate") {
              pagePenalty += 0.15;
              prev3++;
            } else if (violation.impact === "minor") {
              pagePenalty += 0.05;
              prev4++;
            }
          });
          totalScore += Math.max(1, Number((100 - pagePenalty).toFixed(1)));
        });

        const overallScore = groupedAudit.length
          ? Number((totalScore / groupedAudit.length).toFixed(1))
          : 100;
        setscore(overallScore);
        setcritical(prev1);
        setserious(prev2);
        setmoderate(prev3);
        setminor(prev4);

        setAiStatus("loading");
        let recommendations = { fixes: null, warnings: [] };
        let aiSucceeded = false;
        try {
          recommendations = await fetchJson(`${API_URL}/analytics/recommendations`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ audit_id: audit_id_param }),
            credentials: "include"
          });
          if (!Array.isArray(recommendations?.fixes)) {
            throw new Error("AI recommendations returned an invalid response.");
          }
          setfixesdata(recommendations.fixes);
          setAiStatus("ready");
          aiSucceeded = true;
        } catch (error) {
          console.warn("AI recommendations are unavailable:", error);
          setfixesdata(null);
          setAiStatus("error");
          recommendations = {
            fixes: null,
            warnings: [
              "Accessibility results are available, but AI recommendations could not be loaded."
            ]
          };
        }
        setWarningMessage([
          ...(data2.warnings || []),
          ...(recommendations.warnings || [])
        ].join(" "));
        sessionStorage.setItem("auditurl", urlParam);
        sessionStorage.setItem("auditId", audit_id_param);
        sessionStorage.setItem("auditScore", overallScore);
        sessionStorage.setItem("auditCounts", JSON.stringify({
          critical: prev1, serious: prev2, moderate: prev3, minor: prev4
        }));
        sessionStorage.setItem("auditTable", JSON.stringify(groupedAudit));
        if (aiSucceeded) {
          sessionStorage.setItem("auditFixes", JSON.stringify(recommendations.fixes));
        } else {
          sessionStorage.removeItem("auditFixes");
        }
      } catch (error) {
        const code = error?.code || "";
        const isServiceUnavailable = [
          "SCANNING_UNAVAILABLE",
          "SCANNER_NOT_READY",
          "SCANNER_GUARDRAILS_REJECTED",
          "SCANNER_PINNED_FETCH_UNAVAILABLE",
          "BROWSER_INIT_FAILED",
          "PROXY_UPSTREAM_UNAVAILABLE",
          "PROXY_UPSTREAM_TIMEOUT"
        ].includes(code) || error?.status === 503;
        const expected = isServiceUnavailable || [
          "DOMAIN_NOT_APPROVED",
          "DOMAIN_GRANT_INACTIVE",
          "DOMAIN_GRANT_REVOKED",
          "CUSTOMER_SCANNING_RESTRICTED",
          "REDIRECT_NOT_APPROVED",
          "RESOURCE_HOSTS_RESTRICTED",
          "SCAN_RESOURCE_LIMIT_EXCEEDED",
          "SCAN_BUSY",
          "DUPLICATE_AUDIT_IN_PROGRESS",
          "RATE_LIMITED",
          "ACCESSIBILITY_SCAN_TIMEOUT",
          "ACCESSIBILITY_SCAN_FAILED"
        ].includes(code) || error?.status === 429;
        if (!expected) {
          console.error("Accessibility analytics flow failed:", error);
        }
        // Clear any stale previous audit state so a failed assessment never
        // displays old scores, charts, or AI recommendations.
        clearAccountClientState();
        setaudit(null);
        setfixesdata(null);
        setscore(0);
        setcritical(0);
        setserious(0);
        setmoderate(0);
        setminor(0);
        setWarningMessage("");
        setReportStatus(isServiceUnavailable ? "scanner_unavailable" : "error");
        setAiStatus("idle");
        setErrorCode(code);
        setErrorStatus(error?.status ?? null);
        if (error?.status === 429 && error?.retryAfterSeconds) {
          const waitSeconds = Math.max(1, Math.ceil(Number(error.retryAfterSeconds)));
          const baseMessage = code === "SCAN_BUSY"
            ? "Another accessibility scan is currently running."
            : (error.message || "Too many scan requests. Try again later.");
          setErrorCooldownSeconds(waitSeconds);
          setErrorMessage(baseMessage);
        } else if (code === "BROWSER_INIT_FAILED" || code === "SCANNING_UNAVAILABLE" || code === "SCANNER_NOT_READY") {
          setErrorMessage(
            "Our accessibility scanning engine is temporarily unavailable. This is an issue on IntelliAccess's side, not a problem with your website. Previously saved reports remain accessible."
          );
        } else if (code === "PROXY_UPSTREAM_UNAVAILABLE" || code === "PROXY_UPSTREAM_TIMEOUT") {
          setErrorMessage(
            "We could not reach the IntelliAccess scanning service in time. Please try again shortly."
          );
        } else {
          setErrorMessage(error.message || "The accessibility assessment could not be completed.");
        }
        if (error.status === 401) {
          setErrorAction({ href: "/login", label: "Sign in again" });
        }
      } finally {
        setloading(false);
      }
    }
    fullAuditFlow();
  }, [searchParams, retryNonce]);

  const hasErrorCooldown = errorCooldownSeconds > 0;
  useEffect(() => {
    if (!hasErrorCooldown) return undefined;
    const timer = window.setInterval(() => {
      setErrorCooldownSeconds((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [hasErrorCooldown]);

  const isFailedState = reportStatus === "error" || reportStatus === "scanner_unavailable";
  const isRetryableError = isFailedState
    && errorStatus !== 401
    && ![
      "DOMAIN_NOT_APPROVED",
      "DOMAIN_GRANT_INACTIVE",
      "DOMAIN_GRANT_REVOKED",
      "CUSTOMER_SCANNING_RESTRICTED",
      "REDIRECT_NOT_APPROVED",
      "RESOURCE_HOSTS_RESTRICTED",
      "AUDIT_NOT_FOUND",
      "AUDIT_URL_MISMATCH",
      "SCANNING_UNAVAILABLE",
      "SCANNER_NOT_READY",
      "SCANNER_GUARDRAILS_REJECTED",
      "SCANNER_PINNED_FETCH_UNAVAILABLE",
      "SCAN_RESOURCE_LIMIT_EXCEEDED",
      "BROWSER_INIT_FAILED"
    ].includes(errorCode);

  const errorBadgeLabel = reportStatus === "scanner_unavailable"
    ? "Service temporarily unavailable"
    : errorStatus === 429 || errorCode === "DUPLICATE_AUDIT_IN_PROGRESS"
      ? "Queue / rate limit"
      : ["DOMAIN_NOT_APPROVED", "DOMAIN_GRANT_INACTIVE", "DOMAIN_GRANT_REVOKED", "CUSTOMER_SCANNING_RESTRICTED", "REDIRECT_NOT_APPROVED", "RESOURCE_HOSTS_RESTRICTED"].includes(errorCode)
        ? "Authorization required"
        : errorStatus === 401
          ? "Authentication required"
          : "Assessment failed";

  const canPrintReport = !loading
    && !isFailedState
    && !errorMessage
    && reportStatus === "ready"
    && aiStatus === "ready"
    && Array.isArray(audit)
    && Array.isArray(fixesdata);

  const textcolor = useMemo(() => {
    if (score >= 90) return 'text-green-500';
    else if (score >= 50) return 'text-yellow-500';
    else return 'text-red-500';
  }, [score]);

  const ringcolor = useMemo(() => {
    if (score >= 90) return '#0CCE6B';
    else if (score >= 50) return '#FFA400';
    else return '#FF4E42';
  }, [score]);

  return (
    <div className="relative w-full">
      <div id="report" className={`${poppins.className} min-h-screen relative print:hidden mb-4`}>
        <div className="flex items-center justify-between px-4 sm:px-8 py-4">
          <Image unoptimized width={407} height={166} className="h-12 w-auto object-contain sm:h-16" src="/IAlogo.png" alt="IntelliAccess" />
          <div className="flex items-center gap-2">
            <AdminDashboardLink variant="light" />
            <button
              type="button"
              disabled={loggingOut}
              onClick={handlelogout}
              className="flex items-center gap-2 px-3 sm:px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 cursor-pointer disabled:cursor-wait disabled:opacity-60 print:hidden text-sm sm:text-base"
            >
              <LogOutIcon className="w-4 h-4 sm:w-5 sm:h-5" />
              {loggingOut ? "Logging out..." : "Logout"}
            </button>
          </div>
        </div>

        {loading && (
          <div role="status" aria-live="polite" className="mx-auto my-12 flex max-w-2xl flex-col items-center justify-center rounded-2xl border border-slate-200 bg-white px-6 py-16 text-center shadow-sm">
            <div className="h-12 w-12 animate-spin rounded-full border-4 border-slate-200 border-t-blue-600 sm:h-14 sm:w-14" />
            <h1 className="mt-5 text-xl font-semibold text-slate-900">
              Running accessibility assessment
            </h1>
            <p className="mt-2 max-w-md text-sm text-slate-600 sm:text-base">
              Analyzing the approved website with Chromium and Axe-core. A scan can take up to 90 seconds.
            </p>
          </div>
        )}
        {!loading && isFailedState && (
          <main className="mx-auto my-8 max-w-3xl px-4 sm:my-12 sm:px-6">
            <section
              role="alert"
              aria-labelledby="assessment-unavailable-heading"
              className="rounded-2xl border border-slate-200 bg-white p-6 shadow-md sm:p-8"
            >
              <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
                <div className={`flex h-12 w-12 shrink-0 items-center justify-center rounded-xl ${
                  reportStatus === "scanner_unavailable"
                    ? "bg-amber-100 text-amber-800"
                    : "bg-red-100 text-red-700"
                }`}>
                  <ShieldAlert className="h-6 w-6" aria-hidden="true" />
                </div>
                <div className="min-w-0 flex-1">
                  <span className={`inline-flex items-center rounded-full px-3 py-1 text-xs font-semibold ${
                    reportStatus === "scanner_unavailable"
                      ? "bg-amber-100 text-amber-900"
                      : "bg-red-100 text-red-800"
                  }`}>
                    {errorBadgeLabel}
                  </span>
                  <h1
                    id="assessment-unavailable-heading"
                    className="mt-3 text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl"
                  >
                    Accessibility assessment unavailable
                  </h1>
                  <p className="mt-2 text-sm leading-relaxed text-slate-700 sm:text-base">
                    {errorMessage}
                    {errorCooldownSeconds > 0
                      ? ` Please try again in ${formatRetryDuration(errorCooldownSeconds)}.`
                      : ""}
                  </p>
                  {url && (
                    <p className="mt-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600 break-all sm:text-sm">
                      Requested URL: <span className="font-medium text-slate-900">{url}</span>
                    </p>
                  )}
                  <p className="mt-3 text-xs text-slate-500">
                    No accessibility score, violation counts, or report have been recorded for this incomplete attempt.
                  </p>
                  <div className="mt-6 flex flex-wrap items-center gap-3">
                    {isRetryableError && (
                      <button
                        type="button"
                        disabled={errorCooldownSeconds > 0}
                        onClick={() => setRetryNonce((count) => count + 1)}
                        className="inline-flex items-center gap-2 rounded-lg bg-blue-700 px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-blue-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        <RefreshCw className="h-4 w-4" aria-hidden="true" />
                        {errorCooldownSeconds > 0
                          ? `Retry in ${formatRetryDuration(errorCooldownSeconds)}`
                          : "Retry assessment"}
                      </button>
                    )}
                    <Link
                      href={errorAction.href}
                      className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-semibold text-slate-800 shadow-sm transition-colors hover:bg-slate-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700"
                    >
                      <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                      {errorAction.label}
                    </Link>
                  </div>
                </div>
              </div>
            </section>
          </main>
        )}
        {!loading && !isFailedState && reportStatus === "ready" && Array.isArray(audit) && (
        <>
        {warningMessage && (
          <div role="status" className="mx-auto my-6 max-w-3xl rounded-lg border border-amber-300 bg-amber-50 p-4 text-amber-900">
            <p>{warningMessage}</p>
            {aiStatus === "error" && reportStatus === "ready" && !loading && (
              <button
                type="button"
                disabled={retryingAi}
                onClick={handleRetryAi}
                className="mt-3 rounded bg-amber-800 px-4 py-2 text-sm font-semibold text-white hover:bg-amber-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-900 disabled:cursor-wait disabled:opacity-60"
              >
                {retryingAi ? "Retrying AI recommendations..." : "Retry AI recommendations"}
              </button>
            )}
          </div>
        )}
        {/* PRINT-ONLY PROFESSIONAL REPORT HEADER */}

        <div className="hidden print:block text-center mb-10">

          <h1 className="text-4xl font-bold text-blue-700">
            IntelliAccess Accessibility Report
          </h1>

          <p className="mt-3 text-lg">
            Website Accessibility Audit
          </p>

          <p className="mt-2 text-gray-600 break-all">
            {url}
          </p>

          <p className="mt-2 text-sm text-gray-500">
            Generated on {generatedAt}
          </p>

        </div>
        <div className="bg-gray-100 p-4 sm:p-6 lg:p-8">
          <div className="flex flex-wrap items-center justify-center gap-2 mb-6 border-b border-gray-300 pb-2 text-center">
            <span className="text-2xl sm:text-3xl font-bold">Accessibility Analytics of - </span>
            <a href={url} target="_blank" rel="noopener noreferrer" className="text-2xl sm:text-3xl font-bold text-blue-800 hover:underline break-all">{url}</a>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6 items-center">
            <div className="bg-white p-6 rounded-xl shadow-md flex flex-col items-center justify-center">
              <h2 className="text-lg font-semibold mb-4">Accessibility Score</h2>
              <div className="relative flex items-center justify-center h-52 w-52 sm:h-64 sm:w-64 rounded-full shadow-lg" style={{ background: `conic-gradient(${ringcolor} ${score}%, #e5e7eb 0)` }}>
                <div className="flex flex-col items-center justify-center w-24 h-24 sm:w-32 sm:h-32 rounded-full bg-white">
                  <p className={`text-3xl sm:text-4xl font-extrabold ${textcolor}`}>{score}</p>
                </div>
              </div>
            </div>

            <div className="bg-white p-6 rounded-xl shadow-md flex flex-col items-center justify-center">
              <h2 className="text-lg font-semibold mb-4">Violation Breakdown</h2>
              <div className="relative h-64 w-64 sm:h-72 sm:w-72">
                <Doughnut data={chartdata} options={{ ...chartoptions, maintainAspectRatio: false }} />
              </div>
            </div>
          </div>

          <div className="space-y-12 mt-8">

          {audit?.map((pageData, pageIndex) => {

            let count = 0;

            return (

              <div key={pageIndex} className="bg-white rounded-xl shadow-lg border overflow-hidden mt-10 avoid-break print-break print-shadow-none">

                {/* PAGE HEADER */}

                <div className="bg-gradient-to-r from-blue-600 to-indigo-600 text-white px-6 py-4">

                  <h2 className="text-lg sm:text-xl font-bold break-words">
                    {pageData.page}
                  </h2>

                  <p className="text-sm opacity-90 mt-1">
                    Total Violations: {pageData.violations.length}
                  </p>

                </div>

                {/* TABLE */}

                <div className="overflow-x-auto print:overflow-visible">

                  <table className="w-full border text-xs sm:text-sm border-gray-300">

                    <thead className="bg-gray-100 sticky top-0 print:static">

                      <tr>
                        <th className="px-2 sm:px-4 py-2 border">S.No</th>

                        <th className="px-2 sm:px-4 py-2 border">
                          <span className="hidden sm:inline">WCAG </span>Rule
                        </th>

                        <th className="px-2 sm:px-4 py-2 border">
                          Impact
                        </th>

                        <th className="px-2 sm:px-4 py-2 border">
                          Violation
                        </th>

                        <th className="px-2 sm:px-4 py-2 border">
                          HTML
                        </th>

                        <th className="px-2 sm:px-4 py-2 border">
                          <span className="hidden sm:inline">CSS </span>Target
                        </th>

                        <th className="px-2 sm:px-4 py-2 border">
                          <span className="hidden sm:inline">Failure </span>Summary
                        </th>

                        <th className="px-2 sm:px-4 py-2 border">
                          Help
                        </th>
                      </tr>

                    </thead>

                    <tbody className="divide-y divide-gray-300">

                      {pageData.violations.map((result, idx) => (

                        <tr
                          key={idx}
                          className="hover:bg-gray-50"
                        >

                          <td className="px-2 sm:px-4 py-2 border text-center">
                            {++count}
                          </td>

                          <td className="px-2 sm:px-4 py-2 border text-center">
                            {result.id}
                          </td>

                          <td className="px-2 sm:px-4 py-2 border text-center">
                            {result.impact}
                          </td>

                          <td className="px-2 sm:px-4 py-2 border text-center">
                            {result.description}
                          </td>

                          <td className="px-2 sm:px-4 py-2 border font-mono text-xs sm:text-sm max-w-xs break-words">
                            <code>
                              {result.nodes?.[0]?.html || "N/A"}
                            </code>
                          </td>

                          <td className="px-2 sm:px-4 py-2 border text-xs">
                            {result.nodes?.[0]?.target?.join(", ") || "N/A"}
                          </td>

                          <td className="px-2 sm:px-4 py-2 border text-xs max-w-lg break-words">
                            {result.nodes?.[0]?.failureSummary || "N/A"}
                          </td>

                          <td className="px-2 sm:px-4 py-2 border text-blue-600 hover:underline text-center">

                            <a
                              href={result.helpUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                            >
                              View
                            </a>

                          </td>

                        </tr>

                      ))}

                    </tbody>

                  </table>

                </div>

              </div>
            );
          })}
        </div>

          <div className="w-full flex flex-col items-center mt-12">
            <h1 className="text-3xl sm:text-4xl font-bold text-blue-900 flex items-center gap-2 text-center">
              <Sparkles className="text-violet-600 animate-pulse" /> AI-Powered Smart Fixes
            </h1>
            <p className="text-gray-600 mt-2 text-sm sm:text-base text-center">✨ Intelligent recommendations generated just for you</p>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6 mt-8 w-full max-w-6xl px-4">
              {fixesdata?.map((f, index) => (
                <div key={index} className="bg-white border border-gray-200 shadow-xl rounded-2xl p-6 relative hover:shadow-2xl hover:border-blue-400 transition-all duration-300">
                  <span className="absolute -top-3 left-4 bg-gradient-to-r from-blue-500 to-purple-500 text-white px-3 py-1 text-xs rounded-full shadow">
                    AI Suggested Fix
                  </span>
                  <div className="flex items-center gap-2 mb-3">
                    <AlertTriangle className="text-red-500" />
                    <h2 className="text-base sm:text-lg font-semibold text-gray-800">Issue</h2>
                  </div>
                  <p className="text-gray-600 mb-4 text-sm sm:text-base">{f.issue}</p>
                  <div className="flex items-center gap-2 mb-2">
                    <Lightbulb className="text-green-500" />
                    <h2 className="text-base sm:text-lg font-semibold text-gray-800">Smart Fix</h2>
                  </div>
                  <p className="text-gray-700 whitespace-pre-line leading-relaxed text-sm sm:text-base">{f.fix}</p>
                </div>
              ))}
            </div>
          </div>
        </div>
        </>
        )}
      </div>

      {canPrintReport && (
        <>
          <button
            type="button"
            onClick={() => window.print()}
            className="
              fixed
              bottom-4
              right-4
              px-5
              py-3
              bg-blue-700
              text-white
              rounded-xl
              shadow-lg
              hover:bg-blue-800
              transition
              z-50
              print:hidden
            "
          >
            Print Report
          </button>

          {/* PROFESSIONAL PRINT REPORT */}
          <PrintReport
            url={url}
            auditId={auditId}
            isAuthenticated={isAuthenticated}
            score={score}
            critical={critical}
            serious={serious}
            moderate={moderate}
            minor={minor}
            audit={audit}
            fixesdata={fixesdata}
            generatedAt={generatedAt}
          />
        </>
      )}

    </div>
    
  );
}

export default function Analytics() {
  return (
    <Suspense fallback={<div>Loading...</div>}>
      <AnalyticsContent />
    </Suspense>
  );
}
