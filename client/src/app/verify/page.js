"use client"

import Link from "next/link"
import Image from "next/image"
import { useEffect, useRef, useState } from "react"
import { API_URL, fetchJson } from "@/lib/api"

const unusableLinkMessage =
  "This verification link is invalid, expired, or already used. Links expire after 24 hours and can only be used once."

export default function VerifyEmail() {
  const [message, setMessage] = useState("Checking your verification link...")
  const [status, setStatus] = useState("loading")
  const verificationTask = useRef(null)

  useEffect(() => {
    let active = true
    if (!verificationTask.current) {
      const token = new URLSearchParams(window.location.search).get("token")
      window.history.replaceState(null, "", "/verify")

      verificationTask.current = token
        ? fetchJson(`${API_URL}/verify`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            body: JSON.stringify({ token }),
          }).then((result) => result.message)
        : Promise.reject(new Error(unusableLinkMessage))
    }

    verificationTask.current
      .then((result) => {
        if (active) {
          setMessage(result)
          setStatus("success")
        }
      })
      .catch((error) => {
        if (active) {
          const unusableToken = error.code === "VERIFICATION_TOKEN_INVALID"
            || error.code === "VERIFICATION_TOKEN_EXPIRED"
            || error.status === 410
          setMessage(unusableToken ? unusableLinkMessage : error.message)
          setStatus("error")
        }
      })

    return () => {
      active = false
    }
  }, [])

  return (
    <main className="flex min-h-screen items-center justify-center bg-slate-950 px-4 py-10 text-white">
      <section className="w-full max-w-lg rounded-2xl border border-white/15 bg-slate-900 p-6 text-center shadow-2xl sm:p-9">
        <Image unoptimized width={407} height={166} className="mx-auto mb-7 h-12 w-auto" src="/IAlogo.png" alt="IntelliAccess" />
        <h1 className="mb-4 text-2xl font-bold sm:text-3xl">Email verification</h1>
        <p
          className={`text-sm leading-6 sm:text-base ${
            status === "error" ? "text-red-200" : "text-slate-100"
          }`}
          role={status === "error" ? "alert" : "status"}
          aria-live={status === "error" ? "assertive" : "polite"}
          aria-atomic="true"
        >
          {message}
        </p>

        {status === "success" && (
          <Link
            className="mt-6 inline-block rounded-lg bg-blue-600 px-5 py-2 font-medium text-white transition hover:bg-blue-500 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-300"
            href="/login"
          >
            Continue to sign in
          </Link>
        )}

        {status === "error" && (
          <div className="mt-6 flex flex-col items-center gap-4 sm:flex-row sm:justify-center">
            <Link
              className="rounded-lg bg-blue-600 px-5 py-2 font-medium text-white transition hover:bg-blue-500 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-300"
              href="/verification-pending"
            >
              Request a new link
            </Link>
            <Link
              className="rounded font-medium text-blue-300 underline underline-offset-4 hover:text-blue-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-blue-300"
              href="/login"
            >
              Back to Sign In
            </Link>
          </div>
        )}
      </section>
    </main>
  )
}
