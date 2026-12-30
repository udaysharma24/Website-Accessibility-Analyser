"use client"

import Link from "next/link"
import Image from "next/image"
import { useEffect, useState } from "react"
import { Poppins } from "next/font/google"
import { API_URL, fetchJson } from "@/lib/api"

const poppins = Poppins({
  subsets: ["latin"],
  weight: ["400"],
})

function getRequestErrorMessage(error) {
  if (error.status !== 429 || !Number.isFinite(error.retryAfterSeconds)) {
    return error.message
  }

  const seconds = Math.max(1, Math.ceil(error.retryAfterSeconds))
  const minutes = Math.ceil(seconds / 60)
  const hours = Math.ceil(minutes / 60)
  const wait = seconds < 60
    ? `${seconds} ${seconds === 1 ? "second" : "seconds"}`
    : minutes < 60
      ? `${minutes} ${minutes === 1 ? "minute" : "minutes"}`
      : `${hours} ${hours === 1 ? "hour" : "hours"}`

  return `${error.message} Try again in about ${wait}.`
}

export default function VerificationPending() {
  const [email, setEmail] = useState("")
  const [password, setPassword] = useState("")
  const [message, setMessage] = useState("")
  const [messageIsError, setMessageIsError] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [emailAuthEnabled, setEmailAuthEnabled] = useState(false)

  useEffect(() => {
    let active = true
    fetchJson(`${API_URL}/features`, { cache: "no-store" })
      .then((features) => {
        if (active) setEmailAuthEnabled(features?.emailAuthEnabled === true)
      })
      .catch((error) => {
        console.warn("Verification resend availability could not be confirmed:", error)
      })
    return () => {
      active = false
    }
  }, [])

  async function handleResend(event) {
    event.preventDefault()
    if (submitting || !emailAuthEnabled) return

    setSubmitting(true)
    setMessage("")
    setMessageIsError(false)
    try {
      const response = await fetchJson(`${API_URL}/verification/resend`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ email, password }),
      })
      setPassword("")
      setMessage(response.message)
    } catch (error) {
      const expected = error?.status === 429
        || [400, 502, 503, 504].includes(error?.status)
        || [
          "RATE_LIMITED",
          "EMAIL_AUTH_UNAVAILABLE",
          "VERIFICATION_EMAIL_DELIVERY_FAILED",
          "VERIFICATION_REQUEST_FAILED",
          "CSRF_TOKEN_REQUIRED",
          "CSRF_TOKEN_INVALID",
          "ORIGIN_REJECTED",
        ].includes(error?.code)
      if (!expected) {
        console.error("Verification email request failed:", error)
      }
      setMessage(getRequestErrorMessage(error))
      setMessageIsError(true)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <main className={`flex min-h-screen items-center justify-center bg-slate-950 px-4 py-10 text-white ${poppins.className}`}>
      <section className="w-full max-w-xl rounded-2xl border border-white/15 bg-slate-900 p-6 shadow-2xl sm:p-9">
        <Image unoptimized width={407} height={166} className="mb-7 h-12 w-auto" src="/IAlogo.png" alt="IntelliAccess" />
        <h1 className="mb-3 text-2xl font-bold sm:text-3xl">Check your inbox</h1>
        <p className="mb-4 text-sm leading-6 text-slate-200 sm:text-base">
          If the address can be registered, we&apos;ll send an email with a link to verify your account.
          Open that link on any device, then sign in when verification is complete.
        </p>
        <p className="mb-2 text-sm leading-6 text-slate-200 sm:text-base">
          Verification links expire 24 hours after they are issued and can only be used once.
          If you don&apos;t see the message, check your spam or junk folder.
        </p>

        <div className="my-7 border-t border-slate-700 pt-6">
          <h2 className="mb-2 text-lg font-semibold">Need a fresh link?</h2>
          {!emailAuthEnabled && (
            <p className="mb-4 rounded-lg border border-amber-300 bg-amber-950/60 p-3 text-sm leading-6 text-amber-100" role="status" aria-live="polite">
              Email verification and resend are temporarily unavailable. Google sign-in remains available.
            </p>
          )}
          <p className="mb-5 text-sm leading-6 text-slate-300">
            Confirm the email address and password used for the account. For your privacy, the response
            won&apos;t reveal whether an account exists.
          </p>
          <form onSubmit={handleResend} aria-busy={submitting}>
            <label htmlFor="resend-email" className="mb-1 block text-sm font-medium text-slate-100">
              Email address
            </label>
            <input
              id="resend-email"
              name="email"
              type="email"
              autoComplete="email"
              required
              disabled={!emailAuthEnabled || submitting}
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              className="mb-4 w-full rounded-lg border border-slate-500 bg-slate-950 px-3 py-2 text-white placeholder:text-slate-400 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-300"
            />

            <label htmlFor="resend-password" className="mb-1 block text-sm font-medium text-slate-100">
              Password
            </label>
            <input
              id="resend-password"
              name="password"
              type="password"
              autoComplete="current-password"
              required
              disabled={!emailAuthEnabled || submitting}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              className="mb-4 w-full rounded-lg border border-slate-500 bg-slate-950 px-3 py-2 text-white placeholder:text-slate-400 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-300"
            />

            {message && (
              <p
                className={`mb-4 rounded-lg border p-3 text-sm ${
                  messageIsError
                    ? "border-red-300 bg-red-950/70 text-red-100"
                    : "border-emerald-300 bg-emerald-950/70 text-emerald-100"
                }`}
                role={messageIsError ? "alert" : "status"}
                aria-live={messageIsError ? "assertive" : "polite"}
              >
                {message}
              </p>
            )}

            <button
              type="submit"
              disabled={submitting || !emailAuthEnabled}
              className="w-full rounded-lg bg-blue-600 px-4 py-2 font-semibold text-white transition hover:bg-blue-500 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-300 disabled:cursor-wait disabled:opacity-60"
            >
              {submitting ? "Requesting link..." : "Resend verification email"}
            </button>
            <p className="mt-2 min-h-5 text-sm text-slate-300" role="status" aria-live="polite">
              {submitting ? "Submitting your verification request." : ""}
            </p>
          </form>
        </div>

        <div className="mt-6 rounded-xl border border-slate-700 bg-slate-950/60 p-4">
          <p className="text-sm text-slate-200">
            Already registered and verified? Sign in to access your IntelliAccess account.
          </p>
          <Link
            href="/login"
            className="mt-3 inline-flex w-full items-center justify-center rounded-lg border border-blue-300/60 bg-blue-950/70 px-4 py-2 text-sm font-semibold text-blue-100 transition hover:bg-blue-900/80 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-300 sm:w-auto"
          >
            Sign in to existing account
          </Link>
        </div>
      </section>
    </main>
  )
}
