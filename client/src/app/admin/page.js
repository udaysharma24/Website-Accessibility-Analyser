'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { API_URL, fetchJson } from '@/lib/api';

const emptyCounts = {
  pending_requests: 0,
  approved_domains: 0,
  rejected_requests: 0,
  revoked_domains: 0
};

const actions = {
  approve: 'Approve',
  reject: 'Reject',
  revoke: 'Revoke'
};

async function fetchAdminRequests() {
  return fetchJson(`${API_URL}/admin/domain-requests`, {
    credentials: 'include',
    cache: 'no-store'
  });
}

export default function AdminDashboardPage() {
  const [counts, setCounts] = useState(emptyCounts);
  const [requests, setRequests] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [accessDenied, setAccessDenied] = useState(false);
  const [review, setReview] = useState(null);
  const [ownershipVerified, setOwnershipVerified] = useState(false);
  const [ownershipEvidence, setOwnershipEvidence] = useState('');
  const [administratorRemarks, setAdministratorRemarks] = useState('');
  const [actionError, setActionError] = useState('');
  const [saving, setSaving] = useState(false);

  const loadRequests = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const data = await fetchAdminRequests();
      setCounts({ ...emptyCounts, ...data.counts });
      setRequests(Array.isArray(data.requests) ? data.requests : []);
    } catch (error) {
      setLoadError(error.message);
      setAccessDenied(error.status === 401 || error.status === 403);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    fetchAdminRequests()
      .then((data) => {
        if (!active) return;
        setCounts({ ...emptyCounts, ...data.counts });
        setRequests(Array.isArray(data.requests) ? data.requests : []);
      })
      .catch((error) => {
        if (active) {
          setLoadError(error.message);
          setAccessDenied(error.status === 401 || error.status === 403);
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  function beginReview(request, action) {
    setReview({ request, action });
    setOwnershipVerified(false);
    setOwnershipEvidence('');
    setAdministratorRemarks('');
    setActionError('');
  }

  async function submitReview(event) {
    event.preventDefault();
    if (!review || saving) return;
    const { request, action } = review;
    if (action === 'approve' && (!ownershipVerified || ownershipEvidence.trim().length < 5)) {
      setActionError('Confirm manual verification and provide an evidence reference.');
      return;
    }
    if (!window.confirm(`${actions[action]} ${request.hostname} for this customer?`)) return;

    setSaving(true);
    setActionError('');
    try {
      await fetchJson(`${API_URL}/admin/domain-requests/${encodeURIComponent(request.id)}/${action}`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ownershipVerified,
          ownershipEvidence,
          administratorRemarks
        })
      });
      setReview(null);
      await loadRequests();
    } catch (error) {
      setActionError(error.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <main className="min-h-screen bg-slate-950 px-4 py-8 text-white sm:px-8">
      <div className="mx-auto max-w-6xl">
        <div className="mb-8 flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold">Super Admin Dashboard</h1>
            <p className="mt-2 text-slate-300">Review customer domain authorization requests.</p>
          </div>
          <Link href="/url_input" className="rounded-lg border border-slate-500 px-4 py-2 hover:bg-slate-800">
            Back to scanning
          </Link>
        </div>

        {accessDenied && (
          <div role="alert" className="rounded-xl border border-red-400/50 bg-red-950/50 p-5 text-red-100">
            <h2 className="font-semibold">Administrator access required</h2>
            <p className="mt-2">{loadError}</p>
            <Link href="/url_input" className="mt-3 inline-block underline">Return to IntelliAccess</Link>
          </div>
        )}

        {!accessDenied && (
          <>
        {loading && <p role="status" className="mb-5 text-slate-300">Loading domain requests…</p>}
        {loadError && (
          <div role="alert" className="mb-5 rounded-lg border border-red-400/50 bg-red-950/50 p-4 text-red-100">
            <p>{loadError}</p>
            <button type="button" onClick={loadRequests} className="mt-3 underline">Retry</button>
          </div>
        )}

        {!loadError && (
          <>
            <section aria-label="Domain request totals" className="mb-8 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {[
                ['Pending requests', counts.pending_requests],
                ['Approved domains', counts.approved_domains],
                ['Rejected requests', counts.rejected_requests],
                ['Revoked domains', counts.revoked_domains]
              ].map(([label, count]) => (
                <div key={label} className="rounded-xl border border-slate-700 bg-slate-900 p-4">
                  <p className="text-sm text-slate-300">{label}</p>
                  <p className="mt-2 text-3xl font-bold">{Number(count) || 0}</p>
                </div>
              ))}
            </section>

            {requests.length === 0 && !loading && (
              <p className="rounded-xl border border-slate-700 bg-slate-900 p-6 text-slate-300">
                No domain requests have been submitted.
              </p>
            )}
            <div className="space-y-4">
              {requests.map((request) => (
                <article key={request.id} className="rounded-xl border border-slate-700 bg-slate-900 p-5">
                  <div className="flex flex-wrap items-start justify-between gap-4">
                    <div className="min-w-0">
                      <h2 className="break-all text-xl font-semibold">{request.hostname}</h2>
                      <p className="mt-1 text-sm text-blue-200">
                        {request.company_name} · {request.requested_scope} · {request.status}
                      </p>
                      <p className="mt-1 text-sm text-slate-300">
                        {request.customer_name} ({request.customer_email})
                      </p>
                      <p className="mt-3 whitespace-pre-wrap text-sm text-slate-200">{request.justification}</p>
                      {request.ownership_verification_evidence && (
                        <p className="mt-2 text-sm text-slate-300">
                          Verification reference: {request.ownership_verification_evidence}
                        </p>
                      )}
                      {request.administrator_remarks && (
                        <p className="mt-1 text-sm text-slate-300">
                          Administrator remarks: {request.administrator_remarks}
                        </p>
                      )}
                    </div>
                    <p className="text-xs text-slate-400">
                      Submitted {request.submitted_at
                        ? new Date(request.submitted_at).toLocaleString()
                        : 'date unavailable'}
                    </p>
                  </div>

                  <div className="mt-4 flex flex-wrap gap-2">
                    {request.status === 'pending' && (
                      <>
                        <button type="button" onClick={() => beginReview(request, 'approve')} className="rounded-lg bg-emerald-700 px-3 py-2 text-sm font-semibold hover:bg-emerald-600">Approve</button>
                        <button type="button" onClick={() => beginReview(request, 'reject')} className="rounded-lg bg-red-800 px-3 py-2 text-sm font-semibold hover:bg-red-700">Reject</button>
                      </>
                    )}
                    {request.status === 'approved' && (
                      <button type="button" onClick={() => beginReview(request, 'revoke')} className="rounded-lg bg-amber-700 px-3 py-2 text-sm font-semibold hover:bg-amber-600">Revoke</button>
                    )}
                  </div>

                  {review?.request.id === request.id && (
                    <form onSubmit={submitReview} className="mt-4 space-y-3 rounded-lg border border-slate-600 bg-slate-950 p-4">
                      <h3 className="font-semibold">{actions[review.action]} request</h3>
                      {review.action === 'approve' && (
                        <>
                          <label className="flex items-start gap-2 text-sm text-slate-100">
                            <input
                              type="checkbox"
                              checked={ownershipVerified}
                              onChange={(event) => setOwnershipVerified(event.target.checked)}
                              className="mt-1"
                            />
                            I manually verified domain ownership or scanning authorization.
                          </label>
                          <label className="block text-sm text-slate-200" htmlFor={`evidence-${request.id}`}>
                            Evidence or reference used for manual verification
                          </label>
                          <input
                            id={`evidence-${request.id}`}
                            required
                            minLength={5}
                            maxLength={2000}
                            value={ownershipEvidence}
                            onChange={(event) => setOwnershipEvidence(event.target.value)}
                            className="w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2"
                          />
                        </>
                      )}
                      <label className="block text-sm text-slate-200" htmlFor={`remarks-${request.id}`}>
                        Administrator remarks
                      </label>
                      <textarea
                        id={`remarks-${request.id}`}
                        maxLength={2000}
                        rows={2}
                        value={administratorRemarks}
                        onChange={(event) => setAdministratorRemarks(event.target.value)}
                        className="w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2"
                      />
                      {actionError && <p role="alert" className="text-sm text-red-200">{actionError}</p>}
                      <div className="flex gap-2">
                        <button type="submit" disabled={saving} className="rounded-lg bg-blue-600 px-4 py-2 font-semibold hover:bg-blue-500 disabled:opacity-60">
                          {saving ? 'Saving…' : `Confirm ${actions[review.action].toLowerCase()}`}
                        </button>
                        <button type="button" onClick={() => setReview(null)} className="rounded-lg border border-slate-500 px-4 py-2">
                          Cancel
                        </button>
                      </div>
                    </form>
                  )}
                </article>
              ))}
            </div>
          </>
        )}
          </>
        )}
      </div>
    </main>
  );
}
