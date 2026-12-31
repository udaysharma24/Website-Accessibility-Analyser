'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { API_URL, fetchJson } from '@/lib/api';

const statusLabels = {
  pending: 'Pending review',
  approved: 'Approved',
  rejected: 'Rejected',
  revoked: 'Revoked'
};

async function fetchCustomerRequests() {
  return fetchJson(`${API_URL}/domain-requests`, {
    credentials: 'include',
    cache: 'no-store'
  });
}

export default function DomainApprovalRequests({ sessionStatus, unauthorizedHostname }) {
  const [requests, setRequests] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [formOpen, setFormOpen] = useState(Boolean(unauthorizedHostname));
  const [companyName, setCompanyName] = useState('');
  const [hostname, setHostname] = useState(unauthorizedHostname || '');
  const [scope, setScope] = useState('target');
  const [justification, setJustification] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [successMessage, setSuccessMessage] = useState('');

  const loadRequests = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const data = await fetchCustomerRequests();
      setRequests(Array.isArray(data.requests) ? data.requests : []);
    } catch (error) {
      setLoadError(error.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (sessionStatus !== 'authenticated') return undefined;
    let active = true;
    fetchCustomerRequests()
      .then((data) => {
        if (active) setRequests(Array.isArray(data.requests) ? data.requests : []);
      })
      .catch((error) => {
        if (active) setLoadError(error.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [sessionStatus]);

  async function submitRequest(event) {
    event.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setSubmitError('');
    setSuccessMessage('');
    try {
      await fetchJson(`${API_URL}/domain-requests`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ companyName, hostname, scope, justification })
      });
      setSuccessMessage('Your request was submitted for administrator review.');
      setJustification('');
      await loadRequests();
    } catch (error) {
      setSubmitError(error.message);
    } finally {
      setSubmitting(false);
    }
  }

  if (sessionStatus === 'guest' && unauthorizedHostname) {
    return (
      <p className="mt-4 rounded-lg border border-amber-300/50 bg-amber-950/60 p-3 text-sm text-amber-100">
        Customer-specific domain approval requires an account.{' '}
        <Link className="font-semibold underline" href="/login">Sign in</Link> to request access.
      </p>
    );
  }

  if (sessionStatus !== 'authenticated') return null;

  return (
    <section className="mt-6 border-t border-slate-600 pt-5" aria-labelledby="domain-requests-heading">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="domain-requests-heading" className="text-lg font-semibold text-white">
          Domain approval requests
        </h2>
        <button
          type="button"
          onClick={() => setFormOpen((open) => !open)}
          className="rounded-lg border border-blue-300/50 px-3 py-2 text-sm font-semibold text-blue-100 hover:bg-blue-900/60"
        >
          {formOpen ? 'Close request form' : 'Request domain approval'}
        </button>
      </div>

      {formOpen && (
        <form onSubmit={submitRequest} className="mt-4 space-y-3 rounded-xl border border-slate-600 bg-slate-900/80 p-4">
          <label className="block text-sm font-medium text-slate-100" htmlFor="domain-company">
            Company name
          </label>
          <input
            id="domain-company"
            required
            maxLength={160}
            value={companyName}
            onChange={(event) => setCompanyName(event.target.value)}
            className="w-full rounded-lg border border-slate-500 bg-slate-950 px-3 py-2 text-white"
          />
          <label className="block text-sm font-medium text-slate-100" htmlFor="domain-hostname">
            Exact hostname
          </label>
          <input
            id="domain-hostname"
            required
            maxLength={253}
            value={hostname}
            onChange={(event) => setHostname(event.target.value)}
            placeholder="www.example.com"
            className="w-full rounded-lg border border-slate-500 bg-slate-950 px-3 py-2 text-white"
          />
          <label className="block text-sm font-medium text-slate-100" htmlFor="domain-scope">
            Approval purpose
          </label>
          <select
            id="domain-scope"
            value={scope}
            onChange={(event) => setScope(event.target.value)}
            className="w-full rounded-lg border border-slate-500 bg-slate-950 px-3 py-2 text-white"
          >
            <option value="target">Website to scan</option>
            <option value="resource">Supporting resource host</option>
          </select>
          <label className="block text-sm font-medium text-slate-100" htmlFor="domain-justification">
            Business justification
          </label>
          <textarea
            id="domain-justification"
            required
            minLength={20}
            maxLength={2000}
            rows={4}
            value={justification}
            onChange={(event) => setJustification(event.target.value)}
            className="w-full rounded-lg border border-slate-500 bg-slate-950 px-3 py-2 text-white"
          />
          {submitError && <p role="alert" className="text-sm text-red-200">{submitError}</p>}
          {successMessage && <p role="status" className="text-sm text-emerald-200">{successMessage}</p>}
          <button
            type="submit"
            disabled={submitting}
            className="rounded-lg bg-blue-600 px-4 py-2 font-semibold text-white hover:bg-blue-500 disabled:opacity-60"
          >
            {submitting ? 'Submitting…' : 'Submit request'}
          </button>
        </form>
      )}

      <div className="mt-4">
        <h3 className="font-medium text-slate-100">Your requests</h3>
        {loading && <p role="status" className="mt-2 text-sm text-slate-300">Loading requests…</p>}
        {loadError && <p role="alert" className="mt-2 text-sm text-red-200">{loadError}</p>}
        {!loading && !loadError && requests.length === 0 && (
          <p className="mt-2 text-sm text-slate-300">You have not submitted any domain requests.</p>
        )}
        {requests.length > 0 && (
          <ul className="mt-2 space-y-2">
            {requests.map((request) => {
              const isApproved = request.status === 'approved';
              const hasGrantState = typeof request.grant_active === 'boolean';
              const grantInactive = isApproved && hasGrantState && !request.grant_active;
              const statusText = isApproved
                ? (hasGrantState
                  ? (request.grant_active
                    ? 'Approved · Active grant'
                    : 'Approved · Grant inactive')
                  : 'Approved')
                : (statusLabels[request.status] || request.status);
              const statusClass = isApproved && !grantInactive
                ? 'text-emerald-300'
                : grantInactive
                  ? 'text-amber-200'
                  : request.status === 'revoked'
                    ? 'text-rose-300'
                    : 'text-slate-300';
              return (
                <li key={request.id} className="rounded-lg border border-slate-700 bg-slate-900/70 p-3 text-sm">
                  <p className="font-semibold text-white">{request.hostname} · {request.requested_scope}</p>
                  <p className={`mt-1 ${statusClass}`}>
                    {statusText}
                    {request.reviewed_at
                      ? ` · Reviewed ${new Date(request.reviewed_at).toLocaleDateString()}`
                      : request.submitted_at
                        ? ` · Submitted ${new Date(request.submitted_at).toLocaleDateString()}`
                        : ''}
                  </p>
                  {grantInactive && (
                    <p className="mt-1 text-xs text-amber-100">
                      Your request is marked approved, but its active scanning permission is missing or inactive. Please contact Team IntelliAccess.
                    </p>
                  )}
                  {request.status === 'revoked' && (
                    <p className="mt-1 text-xs text-rose-200">
                      Scanning permission has been revoked. Submit a new request if you need access again.
                    </p>
                  )}
                  {request.administrator_remarks && (
                    <p className="mt-1 text-slate-200">Administrator note: {request.administrator_remarks}</p>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
