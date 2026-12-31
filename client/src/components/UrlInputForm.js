'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { CheckCircle2, LogOutIcon, ShieldCheck } from 'lucide-react';
import { Poppins } from 'next/font/google';
import { API_URL, fetchJson, formatRetryDuration, getCsrfToken, performLogout } from '@/lib/api';
import AdminDashboardLink from '@/components/AdminDashboardLink';
import DomainApprovalRequests from '@/components/DomainApprovalRequests';

const poppins = Poppins({
  subsets: ['latin'],
  weight: ['400'],
});

const EXPECTED_URL_INPUT_ERROR_CODES = new Set([
  'DOMAIN_NOT_APPROVED',
  'DOMAIN_GRANT_INACTIVE',
  'DOMAIN_GRANT_REVOKED',
  'REDIRECT_NOT_APPROVED',
  'RESOURCE_HOSTS_RESTRICTED',
  'URL_REQUIRED',
  'INVALID_URL',
  'UNSUPPORTED_URL_SCHEME',
  'URL_CREDENTIALS_NOT_ALLOWED',
  'NON_PUBLIC_DESTINATION',
  'DESTINATION_PORT_NOT_ALLOWED',
  'INVALID_REDIRECT',
  'TOO_MANY_REDIRECTS',
  'SCANNING_UNAVAILABLE',
  'SCANNER_NOT_READY',
  'SCANNER_GUARDRAILS_REJECTED',
  'SCANNER_PINNED_FETCH_UNAVAILABLE',
  'SCAN_RESOURCE_LIMIT_EXCEEDED',
  'CUSTOMER_SCANNING_RESTRICTED',
  'BROWSER_INIT_FAILED',
  'SCAN_BUSY',
  'DUPLICATE_AUDIT_IN_PROGRESS',
  'RATE_LIMITED',
  'TARGET_TIMEOUT',
  'TARGET_UNREACHABLE',
  'DNS_RESOLUTION_FAILED',
  'ACCESSIBILITY_SCAN_TIMEOUT',
  'ACCESSIBILITY_SCAN_FAILED',
]);

function isExpectedUrlInputError(error) {
  return error?.status === 429 || EXPECTED_URL_INPUT_ERROR_CODES.has(error?.code);
}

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
  const [demoHosts, setDemoHosts] = useState([]);
  const [scanError, setScanError] = useState('');
  const [scanErrorSeverity, setScanErrorSeverity] = useState('warning');
  const [unauthorizedHostname, setUnauthorizedHostname] = useState('');
  const [cooldownSeconds, setCooldownSeconds] = useState(0);
  const [rateLimitBaseMessage, setRateLimitBaseMessage] = useState('');
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState('');
  const urlInputRef = useRef(null);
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

  const hasCooldown = cooldownSeconds > 0;
  useEffect(() => {
    if (!hasCooldown) return undefined;
    const timer = window.setInterval(() => {
      setCooldownSeconds((prev) => {
        if (prev <= 1) {
          setRateLimitBaseMessage('');
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [hasCooldown]);

  const displayedScanError = cooldownSeconds > 0 && rateLimitBaseMessage
    ? `${rateLimitBaseMessage} Please try again in ${formatRetryDuration(cooldownSeconds)}.`
    : scanError;

  async function handleclick(e) {
    e.preventDefault();
    if (!newScansEnabled || submitting || cooldownSeconds > 0 || sessionStatus === 'invalid' || sessionStatus === 'unavailable') return;

    setSubmitting(true);
    setScanError('');
    setRateLimitBaseMessage('');
    setUnauthorizedHostname('');
    try {
      const data = await fetchJson(`${API_URL}/url_input`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: url1 }),
      });
      router.push(`/analytics?url=${encodeURIComponent(data.url)}&audit_id=${encodeURIComponent(data.audit_id)}`);
    } catch (error) {
      const expected = isExpectedUrlInputError(error);
      if (!expected) {
        console.error('Could not create an audit:', error);
      }
      setScanErrorSeverity(expected ? 'warning' : 'error');
      const submittedHostname = (() => {
        try {
          return new URL(url1.trim()).hostname.toLowerCase().replace(/\.+$/, '');
        } catch {
          return '';
        }
      })();
      if (error?.code === 'REDIRECT_NOT_APPROVED') {
        const redirectHost = error.redirectHostname || '';
        const originHost = error.originalHostname || submittedHostname;
        setScanError(
          redirectHost
            ? (sessionStatus === 'guest'
              ? `${originHost || 'This website'} redirected to ${redirectHost}, which is not an approved demo website. Sign in to request domain approval for ${redirectHost}.`
              : `${originHost || 'This website'} redirected to ${redirectHost}, which is not yet approved for your account. Request domain approval for ${redirectHost} below.`)
            : (error.message || 'This website redirected to another hostname that is not approved for scanning.')
        );
        setUnauthorizedHostname(redirectHost);
      } else if (error?.code === 'DOMAIN_GRANT_INACTIVE') {
        setScanError(
          error.message || 'This domain request is marked approved, but its active scanning permission is missing or inactive. Please contact Team IntelliAccess.'
        );
        setUnauthorizedHostname('');
      } else if (error?.code === 'DOMAIN_GRANT_REVOKED') {
        setScanError(
          error.message || 'Scanning permission for this domain has been revoked. Submit a new domain approval request below if you need access again.'
        );
        setUnauthorizedHostname(submittedHostname);
      } else if (error?.code === 'DOMAIN_NOT_APPROVED') {
        setScanError(
          sessionStatus === 'guest'
            ? 'Only approved demo websites can be scanned in guest mode. Select an approved demo website below or sign in to request access.'
            : (error.message && /supporting resource/i.test(error.message)
              ? error.message
              : 'This website requires domain approval from Team IntelliAccess before it can be scanned. You can request approval below.')
        );
        setUnauthorizedHostname(submittedHostname);
      } else if (error?.code === 'RESOURCE_HOSTS_RESTRICTED') {
        setScanError(
          error.message || 'External supporting resources required to load this page were blocked because they are not approved for your account.'
        );
        const firstBlocked = error.blockedResourceHosts?.[0] || '';
        setUnauthorizedHostname(firstBlocked);
      } else if (error?.code === 'DUPLICATE_AUDIT_IN_PROGRESS') {
        setScanError(
          error.message || 'Another audit submission from your account is already in progress. Please wait for it to finish.'
        );
      } else if (error?.status === 429 && error?.retryAfterSeconds) {
        const waitSeconds = Math.max(1, Math.ceil(Number(error.retryAfterSeconds)));
        const baseMsg = error.code === 'SCAN_BUSY'
          ? 'The scanner is currently busy running another audit.'
          : (error.message || 'Too many audit submissions. Try again later.');
        setRateLimitBaseMessage(baseMsg);
        setCooldownSeconds(waitSeconds);
        setScanError(`${baseMsg} Please try again in ${formatRetryDuration(waitSeconds)}.`);
      } else {
        setScanError(error?.message || 'The audit request could not be completed.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  useEffect(() => {
    async function fetchSession() {
      try {
        const response = await fetch(`${API_URL}/urlinput`, {
          credentials: 'include',
          cache: 'no-store',
        });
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
        if (!active) return;
        setNewScansEnabled(features?.newScansEnabled === true);
        setDemoHosts(
          Array.isArray(features?.demoHosts)
            ? features.demoHosts.filter(
                (host) => typeof host === 'string' && /^[a-z0-9.-]+$/i.test(host)
              )
            : []
        );
      })
      .catch((error) => {
        console.warn('Scanner availability could not be confirmed:', error);
      });
    return () => {
      active = false;
    };
  }, []);

  function handleSelectDemoHost(host) {
    if (!newScansEnabled || submitting) return;
    seturl1(`https://${host}`);
    setScanError('');
    setUnauthorizedHostname('');
    urlInputRef.current?.focus();
  }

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
      const expected = [400, 401, 403, 429, 502, 503, 504].includes(error?.status)
        || [
          'REAUTHENTICATION_FAILED',
          'NATIVE_REAUTH_REQUIRED',
          'RATE_LIMITED',
          'CSRF_TOKEN_REQUIRED',
          'CSRF_TOKEN_INVALID',
          'ORIGIN_REJECTED',
        ].includes(error?.code);
      if (!expected) {
        console.error('Google account linking could not be started:', error);
      }
      setLinkMessageOverride(error?.message || 'Google linking could not be started.');
      setLinking(false);
    }
  }

  async function handleLogout() {
    if (loggingOut) return;
    setLoggingOut(true);
    setLogoutError('');
    try {
      await performLogout();
      router.replace('/login');
    } catch (error) {
      const expected = [403, 429, 500, 502, 503, 504].includes(error?.status)
        || ['CSRF_TOKEN_REQUIRED', 'CSRF_TOKEN_INVALID', 'ORIGIN_REJECTED', 'LOGOUT_FAILED'].includes(error?.code);
      if (!expected) {
        console.error('Logout request failed:', error);
      }
      setLogoutError(error?.message || 'Sign-out could not be completed. Please try again.');
    } finally {
      setLoggingOut(false);
    }
  }

  return (
    <div className={`w-full max-w-md rounded-2xl border border-white/15 bg-slate-950/85 p-6 text-white shadow-2xl backdrop-blur-xl sm:max-w-lg sm:p-8 md:max-w-2xl ${poppins.className}`}>
      <p className="mb-6 text-center text-2xl font-bold text-white sm:text-3xl">
        Welcome! <span className="text-blue-300">{displayedUsername || (sessionStatus === 'guest' ? 'Guest' : 'User')}</span>
      </p>
      <div className="mb-4 flex flex-wrap items-center justify-end gap-2">
        {sessionStatus === 'authenticated' && (
          <>
            <AdminDashboardLink />
            <button
              type="button"
              disabled={loggingOut}
              onClick={handleLogout}
              className="inline-flex items-center gap-2 rounded-lg border border-red-400/60 bg-red-950/40 px-3 py-2 text-sm font-semibold text-red-100 transition-colors hover:bg-red-900/60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-300 disabled:cursor-wait disabled:opacity-60"
            >
              <LogOutIcon className="h-4 w-4" aria-hidden="true" />
              {loggingOut ? 'Logging out...' : 'Logout'}
            </button>
          </>
        )}
        {sessionStatus === 'guest' && (
          <button
            type="button"
            disabled={loggingOut}
            onClick={handleLogout}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-500/70 bg-slate-900/70 px-3 py-2 text-sm font-semibold text-slate-100 transition-colors hover:bg-slate-800/80 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-300 disabled:cursor-wait disabled:opacity-60"
          >
            <LogOutIcon className="h-4 w-4" aria-hidden="true" />
            {loggingOut ? 'Leaving...' : 'Back to Login'}
          </button>
        )}
      </div>
      {logoutError && (
        <p role="alert" aria-live="assertive" className="mb-4 rounded-lg border border-red-300 bg-red-950/70 p-3 text-sm text-red-100">
          {logoutError}
        </p>
      )}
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
          New accessibility scans are disabled or the secure scanner is not ready. Only administrator-approved website domains can be scanned. Previously saved, authorized reports remain available.
        </p>
      )}
      {(sessionStatus === 'authenticated' || sessionStatus === 'guest') && (
        <aside
          aria-labelledby="authorized-scanning-heading"
          className="mb-4 flex items-start gap-3 rounded-xl border border-blue-400/30 bg-blue-950/45 p-4"
        >
          <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-blue-300" aria-hidden="true" />
          <div>
            <h2 id="authorized-scanning-heading" className="text-sm font-semibold text-blue-100">
              Authorized Website Scanning
            </h2>
            <p className="mt-1 text-sm text-slate-200">
              {sessionStatus === 'authenticated'
                ? 'Only websites approved for your account by Team IntelliAccess (or globally approved demo websites, where enabled) can be scanned. If your domain is not yet approved, please submit a domain approval request below.'
                : 'Guest scanning is restricted to globally approved demonstration websites. Sign in to request domain approval from Team IntelliAccess for your own websites.'}
            </p>
          </div>
        </aside>
      )}
      <label htmlFor="url-input" className="mb-2 block text-base text-slate-100 sm:text-lg">
        Please Enter Website URL:
      </label>
      <input
        ref={urlInputRef}
        type="url"
        id="url-input"
        name="website_url"
        value={url1}
        placeholder="https://example.com"
        disabled={!newScansEnabled}
        aria-invalid={Boolean(displayedScanError)}
        aria-describedby={displayedScanError ? 'url-input-error' : undefined}
        onChange={(e) => seturl1(e.target.value)}
        className="w-full rounded-lg border border-slate-500 bg-slate-900 px-3 py-2 text-sm leading-tight text-white shadow placeholder:text-slate-400 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-300 sm:text-base"
      />
      {displayedScanError && (
        <p
          id="url-input-error"
          role="alert"
          aria-live="assertive"
          className={`mt-3 rounded-lg border p-3 text-sm ${
            scanErrorSeverity === 'warning'
              ? 'border-amber-300/60 bg-amber-950/75 text-amber-100'
              : 'border-red-300 bg-red-950/70 text-red-100'
          }`}
        >
          {displayedScanError}
        </p>
      )}
      <button
        type="button"
        disabled={!newScansEnabled || submitting || cooldownSeconds > 0 || sessionStatus === 'loading' || sessionStatus === 'invalid' || sessionStatus === 'unavailable'}
        className="mt-4 w-full rounded-lg bg-blue-600 py-2 font-semibold text-white shadow-md transition-colors hover:bg-blue-500 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-300 sm:py-3 disabled:cursor-not-allowed disabled:opacity-60"
        onClick={handleclick}
      >
        {submitting
          ? 'Submitting...'
          : cooldownSeconds > 0
            ? `Try again in ${formatRetryDuration(cooldownSeconds)}`
            : 'Get Info'}
      </button>
      {sessionStatus === 'guest' && (
        <section
          aria-labelledby="guest-demo-heading"
          className="mt-6 rounded-xl border border-blue-400/25 bg-slate-900/75 p-5"
        >
          <h2 id="guest-demo-heading" className="text-lg font-semibold text-white">
            Guest Access — Demo Mode
          </h2>
          <p className="mt-1 text-sm text-slate-200">
            Explore IntelliAccess using our approved demonstration websites.
          </p>
          {!newScansEnabled ? (
            <p role="status" className="mt-3 rounded-lg border border-amber-300/40 bg-amber-950/60 p-3 text-sm text-amber-100">
              Demo scanning is temporarily unavailable.
            </p>
          ) : demoHosts.length > 0 ? (
            <ul className="mt-3 flex flex-wrap gap-2" aria-label="Approved demonstration websites">
              {demoHosts.map((host) => {
                const targetUrl = `https://${host}`;
                const selected = url1 === targetUrl;
                return (
                  <li key={host}>
                    <button
                      type="button"
                      disabled={submitting}
                      aria-pressed={selected}
                      aria-label={`Use demo website ${targetUrl}`}
                      onClick={() => handleSelectDemoHost(host)}
                      className={`rounded-full border px-3 py-1.5 text-sm font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-300 disabled:cursor-not-allowed disabled:opacity-50 ${
                        selected
                          ? 'border-blue-300 bg-blue-600 text-white'
                          : 'border-blue-300/40 bg-blue-950/70 text-blue-100 hover:bg-blue-900/80'
                      }`}
                    >
                      {host}
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="mt-3 text-sm text-slate-300">
              No demonstration websites are currently configured.
            </p>
          )}
          <hr className="my-5 border-slate-700" />
          <h3 className="text-base font-semibold text-white">
            Want to audit your company&apos;s website?
          </h3>
          <p className="mt-1 text-sm text-slate-200">
            Sign in and request domain authorization from the IntelliAccess team to unlock private website auditing.
          </p>
          <Link
            href="/login"
            className="mt-4 inline-flex w-full items-center justify-center rounded-lg bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white shadow-md transition-colors hover:bg-blue-500 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-300 sm:w-auto"
          >
            Sign In to Request Access
          </Link>
          <div className="mt-5 rounded-lg border border-blue-400/30 bg-blue-950/40 p-3.5">
            <h3 className="text-sm font-semibold text-blue-100">
              Enjoy seamless sign-ins
            </h3>
            <p className="mt-1 text-sm text-slate-200">
              Create an IntelliAccess account or sign in with Google for faster access and account-specific features.
            </p>
          </div>
        </section>
      )}
      {sessionStatus === 'authenticated' && googleLinked && (
        <div
          role="status"
          className="mt-6 flex items-start gap-3 rounded-xl border border-emerald-400/40 bg-emerald-950/50 p-4"
        >
          <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-300" aria-hidden="true" />
          <div>
            <h2 className="text-sm font-semibold text-emerald-100">
              Google account successfully linked
            </h2>
            <p className="mt-1 text-sm text-emerald-50/90">
              You can sign in directly using Google or your existing email and password, if configured.
            </p>
          </div>
        </div>
      )}
      {sessionStatus === 'authenticated' && authMethod === 'password' && !googleLinked && (
        <form onSubmit={handleGoogleLink} className="mt-6 border-t border-slate-600 pt-5">
          <div className="mb-4 rounded-xl border border-blue-400/30 bg-blue-950/45 p-4">
            <h2 className="text-sm font-semibold text-blue-100">
              Simplify your future sign-ins
            </h2>
            <p className="mt-1 text-sm text-slate-200">
              Link your Google account once to enjoy faster, secure sign-ins using Google, while retaining the option to sign in with your email and password.
            </p>
          </div>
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
      <DomainApprovalRequests
        key={unauthorizedHostname || 'domain-requests'}
        sessionStatus={sessionStatus}
        unauthorizedHostname={unauthorizedHostname}
      />
    </div>
  );
}
