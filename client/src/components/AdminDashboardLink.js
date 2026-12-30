'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { API_URL, fetchJson } from '@/lib/api';

export default function AdminDashboardLink({ variant = 'dark' }) {
  const [authorized, setAuthorized] = useState(false);

  useEffect(() => {
    let active = true;
    fetchJson(`${API_URL}/urlinput`, { credentials: 'include', cache: 'no-store' })
      .then((session) => {
        if (active) setAuthorized(session?.isSuperAdmin === true);
      })
      .catch(() => {
        if (active) setAuthorized(false);
      });
    return () => {
      active = false;
    };
  }, []);

  if (!authorized) return null;
  const colorClasses = variant === 'light'
    ? 'border-blue-300 bg-white text-blue-800 hover:bg-blue-50 focus-visible:outline-blue-700'
    : 'border-blue-300/50 text-blue-100 hover:bg-blue-900/60 focus-visible:outline-blue-300';
  return (
    <Link
      href="/admin"
      className={`rounded-lg border px-3 py-2 text-sm font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 ${colorClasses}`}
    >
      Admin Dashboard
    </Link>
  );
}
