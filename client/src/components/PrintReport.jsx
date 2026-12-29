"use client";

import Image from "next/image";

export default function PrintReport({
  url,
  score,
  critical,
  serious,
  moderate,
  minor,
  audit,
  fixesdata,
  generatedAt
}) {
  const totalViolations =
    critical + serious + moderate + minor;

  return (

    <div className="hidden print:block bg-white text-black">

      {/* COVER PAGE */}
        <section className="min-h-screen bg-white px-16 py-14 flex flex-col justify-between break-after-page">

        {/* TOP HEADER */}
        <div className="flex justify-between items-start border-b border-gray-300 pb-8">

            <div className="flex flex-col items-start">

                <Image
                    unoptimized
                    width={407}
                    height={166}
                    src="/IAlogo.png"
                    alt="IntelliAccess Logo"
                    className="w-72 h-auto object-contain"
                />

                <p className="text-[13px] font-medium tracking-[0.18em] uppercase text-slate-600 mt-1 ml-[5.2rem]">
                    Accessibility Intelligence Platform
                </p>

            </div>

            <div className="flex flex-col items-end pt-3">

                <p className="text-[11px] tracking-[0.28em] uppercase text-slate-500">
                    Confidential Audit Report
                </p>

                <p className="text-sm text-slate-600 mt-4">
                    {generatedAt}
                </p>

            </div>

        </div>

        {/* CENTER CONTENT */}
        <div className="mt-24">

            <p className="text-sm tracking-[0.4em] uppercase text-blue-700 font-semibold mb-8">
            Website Accessibility Assessment
            </p>

            <h1 className="text-[4.2rem] leading-[4.6rem] font-extrabold text-[#0F172A] max-w-4xl">
            Accessibility
            <br />
            Audit Report
            </h1>

            <div className="mt-14 border-l-[5px] border-blue-700 pl-6">

            <p className="text-sm tracking-[0.3em] uppercase text-gray-500 mb-3">
                Audited Website
            </p>

            <p className="text-2xl text-[#0F172A] font-semibold break-all leading-relaxed">
                {url}
            </p>

            </div>

        </div>

        {/* SUMMARY CARDS */}
        <div className="grid grid-cols-3 gap-6 mt-20">

            <div className="border border-gray-200 rounded-xl px-7 py-6 bg-white shadow-sm">
            <p className="text-xs uppercase tracking-[0.25em] text-gray-500 mb-5">
                Accessibility Score
            </p>

            <h2 className="text-5xl font-bold text-blue-700">
                {score}
            </h2>
            </div>

            <div className="border border-gray-200 rounded-xl px-7 py-6 bg-white shadow-sm">
            <p className="text-xs uppercase tracking-[0.25em] text-gray-500 mb-5">
                Total Violations
            </p>

            <h2 className="text-5xl font-bold text-[#0F172A]">
                {critical + serious + moderate + minor}
            </h2>
            </div>

            <div className="border border-gray-200 rounded-xl px-7 py-6 bg-white shadow-sm">
            <p className="text-xs uppercase tracking-[0.25em] text-gray-500 mb-5">
                Compliance Status
            </p>

            <h2 className={`text-4xl font-bold ${
                score >= 90
                ? "text-green-600"
                : score >= 75
                ? "text-yellow-500"
                : "text-red-600"
            }`}>
                {
                score >= 90
                    ? "Excellent"
                    : score >= 75
                    ? "Good"
                    : "Needs Improvement"
                }
            </h2>
            </div>

        </div>

        </section>



      {/* EXECUTIVE SUMMARY */}

        <section className="px-14 py-12 break-before-page bg-white">

        <div className="border-b border-gray-300 pb-5">

            <h2 className="text-4xl font-bold text-slate-900">
            Executive Summary
            </h2>

            <p className="mt-3 text-gray-600 text-lg">
            Consolidated accessibility analysis and WCAG compliance overview.
            </p>

        </div>



        {/* SUMMARY TABLE */}

        <div className="mt-10 overflow-hidden border border-gray-300 rounded-lg">

            <table className="w-full border-collapse">

            <tbody>

                <tr className="border-b">

                <td className="w-1/2 p-5 font-semibold text-slate-800 bg-gray-50">
                    Critical Violations
                </td>

                <td className="p-5 text-red-700 font-bold text-xl">
                    {critical}
                </td>

                </tr>


                <tr className="border-b">

                <td className="p-5 font-semibold text-slate-800 bg-gray-50">
                    Serious Violations
                </td>

                <td className="p-5 text-orange-600 font-bold text-xl">
                    {serious}
                </td>

                </tr>


                <tr className="border-b">

                <td className="p-5 font-semibold text-slate-800 bg-gray-50">
                    Moderate Violations
                </td>

                <td className="p-5 text-yellow-600 font-bold text-xl">
                    {moderate}
                </td>

                </tr>


                <tr>

                <td className="p-5 font-semibold text-slate-800 bg-gray-50">
                    Minor Violations
                </td>

                <td className="p-5 text-green-700 font-bold text-xl">
                    {minor}
                </td>

                </tr>

            </tbody>

            </table>

        </div>



        {/* AUDIT NOTES */}

        <div className="mt-12 border border-gray-300 rounded-lg p-8">

            <h3 className="text-2xl font-bold text-slate-900">
            Audit Methodology
            </h3>

            <div className="mt-6 space-y-4 text-gray-700 leading-relaxed">

            <p>
                • Accessibility analysis performed using automated WCAG compliance testing.
            </p>

            <p>
                • Multi-page crawling executed to identify accessibility risks across core routes.
            </p>

            <p>
                • Violations categorized according to WCAG severity impact levels.
            </p>

            <p>
                • AI-powered remediation recommendations generated for faster resolution.
            </p>

            <p>
                • Findings should be reviewed by accessibility specialists before production deployment.
            </p>

            </div>

        </div>

        </section>

      {/* PAGE-WISE RESULTS */}

      {audit?.map((pageData, pageIndex) => (

        <section
          key={pageIndex}
          className="px-10 py-10 break-before-page"
        >

          {/* PAGE HEADER */}

          <div className="border-l-8 border-blue-700 pl-6 mb-8">

            <h2 className="text-3xl font-bold break-all">
              {pageData.page}
            </h2>

            <p className="mt-3 text-lg text-gray-600">
              Total Violations:
              <span className="font-bold ml-2">
                {pageData.violations.length}
              </span>
            </p>

          </div>



          {/* TABLE */}

          <div className="overflow-hidden border rounded-xl">

            <table className="w-full border-collapse text-sm">

              <thead>

                <tr className="bg-blue-700 text-white">

                    <th className="border p-3 w-[5%]">
                    #
                    </th>

                    <th className="border p-3 w-[12%]">
                    WCAG Rule
                    </th>

                    <th className="border p-3 w-[10%]">
                    Impact
                    </th>

                    <th className="border p-3 w-[22%]">
                    Description
                    </th>

                    <th className="border p-3 w-[20%]">
                    HTML
                    </th>

                    <th className="border p-3 w-[13%]">
                    CSS Target
                    </th>

                    <th className="border p-3 w-[18%]">
                    Failure Summary
                    </th>

                </tr>

              </thead>


              <tbody>

                {pageData.violations.map((v, index) => (

                <tr
                    key={index}
                    className="align-top even:bg-gray-50"
                >

                    <td className="border p-3 text-center">
                    {index + 1}
                    </td>


                    <td className="border p-3 break-words font-medium">
                    {v.id}
                    </td>


                    <td className="border p-3 capitalize font-semibold">

                    <span
                        className={`
                        px-2 py-1 rounded-full text-xs

                        ${v.impact === "critical"
                            ? "bg-red-100 text-red-700"
                            : ""}

                        ${v.impact === "serious"
                            ? "bg-orange-100 text-orange-700"
                            : ""}

                        ${v.impact === "moderate"
                            ? "bg-yellow-100 text-yellow-700"
                            : ""}

                        ${v.impact === "minor"
                            ? "bg-green-100 text-green-700"
                            : ""}
                        `}
                    >
                        {v.impact}
                    </span>

                    </td>


                    <td className="border p-3 break-words">
                    {v.description}
                    </td>


                    <td className="border p-3 font-mono text-xs break-all">

                    {v.nodes?.[0]?.html
                        ?.replace(/\s+/g, " ")
                        ?.slice(0, 250)}

                    ...

                    </td>


                    <td className="border p-3 break-all text-xs">
                    {v.nodes?.[0]?.target?.join(", ")}
                    </td>


                    <td className="border p-3 break-words text-sm">
                    {v.nodes?.[0]?.failureSummary}
                    </td>

                </tr>

                ))}

              </tbody>

            </table>

          </div>

        </section>

      ))}



      {/* AI FIXES */}

      <section className="px-10 py-10 break-before-page">

        <h2 className="text-4xl font-bold border-b-4 border-blue-700 pb-4 mb-10">
          AI Recommended Accessibility Fixes
        </h2>


        <div className="space-y-8">

          {fixesdata?.map((fix, index) => (

            <div
              key={index}
              className="border rounded-2xl p-8"
            >

              <div>

                <h3 className="text-2xl font-bold text-red-600">
                  Accessibility Issue
                </h3>

                <p className="mt-4 text-lg leading-relaxed">
                  {fix.issue}
                </p>

              </div>


              <div className="mt-8">

                <h3 className="text-2xl font-bold text-green-700">
                  AI Recommended Fix
                </h3>

                <p className="mt-4 text-lg leading-relaxed whitespace-pre-line">
                  {fix.fix}
                </p>

              </div>

            </div>

          ))}

        </div>

      </section>



      {/* FOOTER */}

      <section className="px-10 py-12 text-center text-gray-500 text-sm border-t mt-16">

        <p>
          Generated by IntelliAccess
        </p>

        <p className="mt-2">
          Enterprise Accessibility Intelligence Platform
        </p>

      </section>

    </div>

  );

}