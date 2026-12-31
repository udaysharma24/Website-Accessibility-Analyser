"use client"
import { Suspense, useState } from "react"
import { useRouter, useSearchParams } from "next/navigation"
import Link from "next/link"
import Image from "next/image"
import { Poppins } from "next/font/google"
import GoogleLoginButton from "@/components/GoogleLoginButton"
import { API_URL, clearAccountClientState, fetchJson } from "@/lib/api"

const poppins = Poppins({
  subsets: ["latin"],
  weight: ["400"],
})

const INVALID_CREDENTIALS_MESSAGE =
  "Email or password is incorrect, or your account has not been verified."
const CSRF_FAILURE_CODES = new Set([
  "CSRF_TOKEN_REQUIRED",
  "CSRF_TOKEN_INVALID",
  "ORIGIN_REJECTED",
])

function formatRetryWait(retryAfterSeconds) {
  if (!Number.isFinite(retryAfterSeconds)) return ""
  const seconds = Math.max(1, Math.ceil(retryAfterSeconds))
  const minutes = Math.ceil(seconds / 60)
  const hours = Math.ceil(minutes / 60)
  if (seconds < 60) return `${seconds} ${seconds === 1 ? "second" : "seconds"}`
  if (minutes < 60) return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`
  return `${hours} ${hours === 1 ? "hour" : "hours"}`
}

function getExpectedLoginError(error) {
  if (error?.code === "INVALID_CREDENTIALS" || error?.status === 401) {
    return INVALID_CREDENTIALS_MESSAGE
  }
  if (error?.status === 429 || error?.code === "RATE_LIMITED") {
    const wait = formatRetryWait(error?.retryAfterSeconds)
    const base = error?.message || "Too many sign-in attempts. Try again later."
    return wait ? `${base} Try again in about ${wait}.` : base
  }
  if (CSRF_FAILURE_CODES.has(error?.code)) {
    return "Your security session expired. Please refresh the page and try again."
  }
  if (error?.status === 400) {
    return error?.message || "Please enter a valid email address and password."
  }
  if ([502, 503, 504].includes(error?.status)) {
    return "Sign-in is temporarily unavailable. Please try again shortly."
  }
  return null
}

function LoginContent() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const [email, setemail] = useState("")
  const [password, setpassword] = useState("")
  const [loginError, setLoginError] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const [continuingAsGuest, setContinuingAsGuest] = useState(false)
  const oauthStatus = searchParams.get("oauth")
  const oauthMessage = oauthStatus === "link-required"
    ? "This email already belongs to an account. Sign in with your password, then use the Google linking control on the audit page."
    : oauthStatus === "unverified-email"
      ? "Google did not confirm the email address. Verify the email with Google and try again."
      : oauthStatus
        ? "Google sign-in could not be completed. Please try again."
        : ""

  async function handleclick(e) {
    e.preventDefault()
    if (submitting) return
    setSubmitting(true)
    setLoginError("")
    try {
      await fetchJson(`${API_URL}/login`, {
        method: "POST",
        headers: { "Content-type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ email, password }),
      })
      router.push("/url_input")
    } catch (error) {
      const expectedMessage = getExpectedLoginError(error)
      if (expectedMessage !== null) {
        setLoginError(expectedMessage)
      } else {
        console.error("Login request failed:", error)
        setLoginError(error?.message || "Sign-in could not be completed. Please try again.")
      }
    } finally {
      setSubmitting(false)
    }
  }

  async function guestdirect(e) {
    e.preventDefault()
    if (continuingAsGuest || submitting) return
    setContinuingAsGuest(true)
    setLoginError("")
    try {
      await fetchJson(`${API_URL}/auth/guest`, {
        method: "POST",
        credentials: "include",
        cache: "no-store",
      })
      clearAccountClientState()
      router.push("/url_input")
    } catch (error) {
      const expected = [429, 500, 502, 503, 504].includes(error?.status)
        || CSRF_FAILURE_CODES.has(error?.code)
        || error?.code === "GUEST_SESSION_FAILED"
      if (!expected) {
        console.error("Guest session transition failed:", error)
      }
      setLoginError(
        CSRF_FAILURE_CODES.has(error?.code)
          ? "Your security session expired. Please refresh the page and try again."
          : error?.message || "Could not start a guest session. Please try again."
      )
    } finally {
      setContinuingAsGuest(false)
    }
  }

  function handleregister() {
    router.push("/register")
  }

  return (
    <div className={`flex flex-col md:flex-row min-h-screen ${poppins.className}`}>
      <div className="w-full md:w-1/2 flex flex-col items-center md:items-start px-6 sm:px-10 md:px-16 lg:px-24 py-6">
        <Image
          unoptimized
          width={407}
          height={166}
          className="h-12 w-auto object-contain sm:h-14 md:h-16 mb-6 self-start"
          src="/IAlogo.png"
          alt="logo"
        />

        <h1 className="text-2xl sm:text-3xl md:text-4xl font-bold text-black mb-2 text-center md:text-left">
          Welcome Back!
        </h1>
        <p className="text-gray-500 text-base sm:text-lg mb-6 text-center md:text-left">
          Please enter your details
        </p>
        {oauthMessage && (
          <p role="alert" className="w-full md:w-3/4 mb-5 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
            {oauthMessage}
          </p>
        )}

        <form onSubmit={handleclick} className="w-full md:w-3/4" aria-busy={submitting}>
          <label htmlFor="login-email" className="mb-1 block text-sm font-medium text-slate-900 sm:text-base">
            Email address
          </label>
          <input
            id="login-email"
            type="email"
            autoComplete="email"
            required
            disabled={submitting}
            onChange={(event) => setemail(event.target.value)}
            name="email"
            className="mb-4 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm text-slate-950 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 disabled:opacity-70 sm:text-base"
          />

          <label htmlFor="login-password" className="mb-1 block text-sm font-medium text-slate-900 sm:text-base">
            Password
          </label>
          <input
            id="login-password"
            type="password"
            autoComplete="current-password"
            required
            disabled={submitting}
            onChange={(event) => setpassword(event.target.value)}
            name="password"
            className="mb-4 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm text-slate-950 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 disabled:opacity-70 sm:text-base"
          />

          {loginError && (
            <p
              className="mb-4 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-900"
              role="alert"
              aria-live="assertive"
            >
              {loginError}
            </p>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="mb-3 w-full rounded-lg bg-blue-600 py-2 text-sm font-semibold text-white transition hover:bg-blue-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 disabled:cursor-wait disabled:opacity-60 sm:text-base"
          >
            {submitting ? "Signing in..." : "Sign In"}
          </button>
          <Link
            href="/verification-pending"
            className="mb-6 inline-block rounded text-sm font-medium text-blue-800 underline underline-offset-2 hover:text-blue-950 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700"
          >
            Need help verifying your email?
          </Link>
        </form>

        <button
          type="button"
          disabled={continuingAsGuest || submitting}
          className="mb-4 w-full rounded-lg border border-gray-400 bg-gray-200 py-2 text-sm text-gray-900 transition hover:bg-gray-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 disabled:cursor-wait disabled:opacity-60 md:w-3/4 sm:text-base"
          onClick={guestdirect}
        >
          {continuingAsGuest ? "Starting guest session..." : "Continue as Guest"}
        </button>

        <button
          className="w-full md:w-3/4 bg-emerald-500 text-white py-2 rounded-lg mb-6 text-sm sm:text-base hover:bg-emerald-600 transition"
          onClick={handleregister}
        >
          No Account? Create One
        </button>

        <div className="w-full md:w-3/4">
          <GoogleLoginButton />
        </div>
      </div>

      {/* Right side (image) */}
      <div className="hidden md:flex w-full md:w-1/2 items-center justify-center overflow-hidden">
        <Image
          unoptimized
          width={5209}
          height={5209}
          className="object-cover h-full w-full"
          src="/Data_security_01.jpg"
          alt="image"
        />
      </div>
    </div>
  )
}

export default function Login() {
  return (
    <Suspense fallback={<div role="status">Loading sign-in…</div>}>
      <LoginContent />
    </Suspense>
  )
}
