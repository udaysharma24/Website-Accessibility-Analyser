'use client';

import { useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Image from 'next/image';
import { Poppins } from 'next/font/google';
import { API_URL, fetchJson, getCsrfToken } from '@/lib/api';

const poppins = Poppins({
  subsets: ['latin'],
  weight: ['400'],
});

export default function UrlInputForm() {
  const [url1, seturl1] = useState('');
  const [displayedUsername, setDisplayedUsername] = useState(null);
  const [sessionStatus, setSessionStatus] = useState('loading');
  const [authMethod, setAuthMethod] = useState(null);
  const [googleLinked, setGoogleLinked] = useState(false);
  const [linkPassword, setLinkPassword] = useState('');
  const [linking, setLinking] = useState(false);
  const [linkMessageOverride, setLinkMessageOverride] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [newScansEnabled, setNewScansEnabled] = useState(false);
  const [scanError, setScanError] = useState('');
  const router = useRouter();
  const searchParams = useSearchParams();
  const linkResult = searchParams.get('google_link');
  const queryLinkMessage = linkResult === 'success'
    ? 'Google is now linked to your account.'
    : linkResult === 'conflict'
      ? 'That Google account is already linked elsewhere or does not match your account email.'
      : linkResult === 'reauth-required'
        ? 'Your password reauthentication expired. Please start the linking process again.'
        : linkResult
          ? 'Google linking could not be completed. Please try again.'
          : '';
  const linkMessage = linkMessageOverride ?? queryLinkMessage;

  async function handleclick(e) {
    e.preventDefault();
    if (!newScansEnabled || submitting || sessionStatus === 'invalid' || sessionStatus === 'unavailable') return;

    setSubmitting(true);
    setScanError('');
    try {
      const data = await fetchJson(`${API_URL}/url_input`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: url1 }),
      });
      router.push(`/analytics?url=${encodeURIComponent(data.url)}&audit_id=${encodeURIComponent(data.audit_id)}`);
    } catch (error) {
      console.error('Could not create an audit:', error);
      setScanError(error.message);
    } finally {
      setSubmitting(false);
    }
  }

  useEffect(() => {
    async function fetchSession() {
      try {
        const response = await fetch(`${API_URL}/urlinput`, { credentials: 'include' });
        if (!response.ok) {
          if (response.status === 401) {
            setSessionStatus('invalid');
            setDisplayedUsername(null);
            return;
          }
          throw new Error(`Session status could not be loaded (HTTP ${response.status}).`);
        }
        const data = await response.json();
        setDisplayedUsername(data.username);
        setAuthMethod(data.authMethod);
        setGoogleLinked(data.googleLinked === true);
        setSessionStatus(data.authenticated ? 'authenticated' : 'guest');
      } catch (error) {
        console.error('Failed to fetch session information:', error);
        setSessionStatus('unavailable');
      }
    }

    fetchSession();
  }, []);

  useEffect(() => {
    let active = true;
    fetchJson(`${API_URL}/features`, { cache: 'no-store' })
      .then((features) => {
        if (active) setNewScansEnabled(features?.newScansEnabled === true);
      })
      .catch((error) => {
        console.warn('Scanner availability could not be confirmed:', error);
      });
    return () => {
      active = false;
    };
  }, []);

  async function handleGoogleLink(e) {
    e.preventDefault();
    if (linking) return;
    setLinking(true);
    setLinkMessageOverride('');
    try {
      const { linkToken } = await fetchJson(`${API_URL}/auth/link/reauth`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: linkPassword }),
      });
      const form = document.createElement('form');
      form.method = 'POST';
      form.action = `${API_URL}/auth/google/link`;
      for (const [name, value] of [
        ['linkToken', linkToken],
        ['csrfToken', await getCsrfToken()],
      ]) {
        const input = document.createElement('input');
        input.type = 'hidden';
        input.name = name;
        input.value = value;
        form.appendChild(input);
      }
      document.body.appendChild(form);
      form.submit();
    } catch (error) {
      console.error('Google account linking could not be started:', error);
      setLinkMessageOverride(error.message);
      setLinking(false);
    }
  }

  return (
    <div className={`w-full max-w-md rounded-2xl border border-white/15 bg-slate-950/85 p-6 text-white shadow-2xl backdrop-blur-xl sm:max-w-lg sm:p-8 md:max-w-2xl ${poppins.className}`}>
      <p className="mb-6 text-center text-2xl font-bold text-white sm:text-3xl">
        Welcome! <span className="text-blue-300">{displayedUsername || (sessionStatus === 'guest' ? 'Guest' : 'User')}</span> 🙏😀
      </p>
      {sessionStatus === 'invalid' && (
        <p role="alert" className="mb-4 rounded border border-red-300 bg-red-950/70 p-3 text-red-100">
          Your sign-in session is no longer valid. Sign in again before creating an audit.
        </p>
      )}
      {sessionStatus === 'unavailable' && (
        <p role="alert" className="mb-4 rounded border border-red-300 bg-red-950/70 p-3 text-red-100">
          Your session could not be verified. Refresh the page or sign in again before creating an audit.
        </p>
      )}
      {linkMessage && (
        <p role="status" className="mb-4 rounded border border-blue-300 bg-blue-950/70 p-3 text-blue-100">
          {linkMessage}
        </p>
      )}
      {!newScansEnabled && (
        <p role="status" aria-live="polite" className="mb-4 rounded border border-amber-300 bg-amber-950/70 p-3 text-sm text-amber-100">
          New accessibility scans are temporarily unavailable while secure scanning infrastructure is configured. Previously saved, authorized reports remain available.
        </p>
      )}
      {scanError && (
        <p role="alert" aria-live="assertive" className="mb-4 rounded border border-red-300 bg-red-950/70 p-3 text-sm text-red-100">
          {scanError}
        </p>
      )}
      <label htmlFor="url-input" className="mb-2 block text-base text-slate-100 sm:text-lg">
        Please Enter Website URL:
      </label>
      <input
        type="url"
        id="url-input"
        name="website_url"
        placeholder="https://example.com"
        disabled={!newScansEnabled}
        onChange={(e) => seturl1(e.target.value)}
        className="w-full rounded-lg border border-slate-500 bg-slate-900 px-3 py-2 text-sm leading-tight text-white shadow placeholder:text-slate-400 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-300 sm:text-base"
      />
      <button
        type="button"
        disabled={!newScansEnabled || submitting || sessionStatus === 'loading' || sessionStatus === 'invalid' || sessionStatus === 'unavailable'}
        className="mt-4 w-full rounded-lg bg-blue-600 py-2 font-semibold text-white shadow-md transition-colors hover:bg-blue-500 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-300 sm:py-3 disabled:cursor-wait disabled:opacity-60"
        onClick={handleclick}
      >
        {submitting ? 'Submitting...' : 'Get Info'}
      </button>
      {sessionStatus === 'authenticated' && authMethod === 'password' && googleLinked && (
        <p role="status" className="mt-6 border-t border-slate-600 pt-4 text-sm text-slate-100">
          A Google account is linked to this account.
        </p>
      )}
      {sessionStatus === 'authenticated' && authMethod === 'password' && !googleLinked && (
        <form onSubmit={handleGoogleLink} className="mt-6 border-t border-slate-600 pt-4">
          <label htmlFor="link-google-password" className="mb-2 block text-sm font-medium text-slate-100">
            Link Google to this account
          </label>
          <input
            id="link-google-password"
            type="password"
            autoComplete="current-password"
            value={linkPassword}
            onChange={(event) => setLinkPassword(event.target.value)}
            placeholder="Re-enter your password"
            required
            className="w-full rounded-lg border border-slate-500 bg-slate-900 px-3 py-2 text-sm text-white placeholder:text-slate-400 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-300"
          />
          <button
            type="submit"
            disabled={linking || !linkPassword}
            className="mt-3 w-full rounded-lg bg-emerald-700 py-2 text-sm font-semibold text-white hover:bg-emerald-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-300 disabled:cursor-wait disabled:opacity-60"
          >
            {linking ? 'Verifying...' : 'Verify password and link Google'}
          </button>
        </form>
      )}
    </div>
  );
}
