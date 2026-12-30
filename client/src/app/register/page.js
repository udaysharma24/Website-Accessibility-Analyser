"use client"

import { useEffect, useState } from "react"
import { useRouter } from "next/navigation"
import Link from "next/link"
import { Poppins } from "next/font/google"
import Image from "next/image"
import { API_URL, fetchJson } from "@/lib/api"

const poppins = Poppins({
  subsets: ["latin"],
  weight: ["400"],
})

export default function Register() {
  const router = useRouter()
  const [username, setUsername] = useState("")
  const [email, setEmail] = useState("")
  const [password, setPassword] = useState("")
  const [errorMessage, setErrorMessage] = useState("")
  const [errorCode, setErrorCode] = useState(null)
  const [canRequestAnotherLink, setCanRequestAnotherLink] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [emailAuthEnabled, setEmailAuthEnabled] = useState(false)

  useEffect(() => {
    let active = true
    fetchJson(`${API_URL}/features`, { cache: "no-store" })
      .then((features) => {
        if (active) setEmailAuthEnabled(features?.emailAuthEnabled === true)
      })
      .catch((error) => {
        console.warn("Email registration availability could not be confirmed:", error)
      })
    return () => {
      active = false
    }
  }, [])

  async function handleSubmit(event) {
    event.preventDefault()
    if (submitting || !emailAuthEnabled) return

    setSubmitting(true)
    setErrorMessage("")
    setErrorCode(null)
    setCanRequestAnotherLink(false)
    try {
      await fetchJson(`${API_URL}/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ username, email, password }),
      })
      router.push("/verification-pending")
    } catch (error) {
      const expected = error?.code === "ACCOUNT_ALREADY_EXISTS"
        || error?.code === "ACCOUNT_PENDING_VERIFICATION"
        || error?.code === "VERIFICATION_EMAIL_DELIVERY_FAILED"
        || error?.code === "EMAIL_AUTH_UNAVAILABLE"
        || error?.code === "CSRF_TOKEN_REQUIRED"
        || error?.code === "CSRF_TOKEN_INVALID"
        || error?.code === "ORIGIN_REJECTED"
        || error?.code === "RATE_LIMITED"
        || [400, 429, 502, 503, 504].includes(error?.status)
      if (!expected) {
        console.error("Registration request failed:", error)
      }
      setErrorCode(error?.code || null)
      setErrorMessage(
        error?.code === "ACCOUNT_ALREADY_EXISTS"
          ? "An account already exists with this email address. Please sign in to your existing IntelliAccess account."
          : error.message
      )
      setCanRequestAnotherLink(
        error?.code === "VERIFICATION_EMAIL_DELIVERY_FAILED"
        || error?.code === "ACCOUNT_PENDING_VERIFICATION"
      )
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <main className={`flex min-h-screen flex-col md:flex-row ${poppins.className}`}>
      <section className="flex w-full flex-col items-center px-6 py-6 sm:px-10 md:w-1/2 md:items-start md:px-16 lg:px-24">
        <Image
          unoptimized
          width={407}
          height={166}
          className="mb-6 h-12 w-auto object-contain self-start sm:h-14 md:h-16"
          src="/IAlogo.png"
          alt="IntelliAccess"
        />

        <h1 className="mb-2 text-center text-2xl font-bold text-slate-950 sm:text-3xl md:text-left md:text-4xl">
          Create your account
        </h1>
        <p className="mb-6 text-center text-base text-slate-600 sm:text-lg md:text-left">
          Enter your details to get started.
        </p>

        {!emailAuthEnabled && (
          <div className="mb-5 w-full rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950 md:w-3/4" role="status" aria-live="polite">
            <p>Email-based registration is temporarily unavailable. Google sign-in remains available.</p>
            <Link href="/login" className="mt-1 inline-block font-semibold underline underline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700">
              Continue to sign in
            </Link>
          </div>
        )}

        <form onSubmit={handleSubmit} className="w-full md:w-3/4" aria-busy={submitting}>
          <label htmlFor="register-name" className="mb-1 block text-sm font-medium text-slate-900 sm:text-base">
            Name
          </label>
          <input
            id="register-name"
            type="text"
            name="username"
            autoComplete="name"
            required
            disabled={!emailAuthEnabled || submitting}
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            className="mb-4 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-950 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 sm:text-base"
          />

          <label htmlFor="register-email" className="mb-1 block text-sm font-medium text-slate-900 sm:text-base">
            Email address
          </label>
          <input
            id="register-email"
            type="email"
            name="email"
            autoComplete="email"
            required
            disabled={!emailAuthEnabled || submitting}
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            className="mb-4 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-950 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 sm:text-base"
          />

          <label htmlFor="register-password" className="mb-1 block text-sm font-medium text-slate-900 sm:text-base">
            Password
          </label>
          <input
            id="register-password"
            type="password"
            name="password"
            autoComplete="new-password"
            required
            disabled={!emailAuthEnabled || submitting}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            className="mb-6 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-950 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 sm:text-base"
          />

          {errorMessage && (
            <div
              className={`mb-4 rounded-lg border p-3 text-sm ${
                errorCode === "ACCOUNT_ALREADY_EXISTS" || errorCode === "ACCOUNT_PENDING_VERIFICATION"
                  ? "border-amber-300 bg-amber-50 text-amber-950"
                  : "border-red-300 bg-red-50 text-red-900"
              }`}
              role="alert"
              aria-live="assertive"
            >
              <p>{errorMessage}</p>
              {errorCode === "ACCOUNT_ALREADY_EXISTS" && (
                <Link
                  href="/login"
                  className="mt-2 inline-block rounded font-semibold text-blue-800 underline underline-offset-2 hover:text-blue-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700"
                >
                  Sign in to your account
                </Link>
              )}
              {canRequestAnotherLink && (
                <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
                  <Link
                    href="/verification-pending"
                    className="inline-block rounded font-semibold text-blue-800 underline underline-offset-2 hover:text-blue-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700"
                  >
                    {errorCode === "ACCOUNT_PENDING_VERIFICATION"
                      ? "Request a new verification link"
                      : "Try requesting a verification link again"}
                  </Link>
                  {errorCode === "ACCOUNT_PENDING_VERIFICATION" && (
                    <Link
                      href="/login"
                      className="inline-block rounded font-medium text-slate-900 underline underline-offset-2 hover:text-slate-950 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700"
                    >
                      Go to Sign In
                    </Link>
                  )}
                </div>
              )}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting || !emailAuthEnabled}
            className="w-full rounded-lg bg-blue-600 py-2 text-sm font-semibold text-white transition hover:bg-blue-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 disabled:cursor-wait disabled:opacity-60 sm:text-base"
          >
            {submitting ? "Creating account..." : "Create Account"}
          </button>
          <p className="mt-3 min-h-5 text-sm text-slate-600" role="status" aria-live="polite">
            {submitting ? "Submitting your account request." : ""}
          </p>
        </form>
      </section>

      <div className="hidden w-full items-center justify-center overflow-hidden md:flex md:w-1/2">
        <Image
          unoptimized
          width={7730}
          height={7730}
          className="h-full w-full object-cover"
          src="/register_page.jpg"
          alt=""
        />
      </div>
    </main>
  )
}
