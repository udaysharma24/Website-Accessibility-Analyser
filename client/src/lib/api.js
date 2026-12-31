const configuredApiUrl = process.env.NEXT_PUBLIC_API_URL?.trim();

// Default to the same-origin Next.js API proxy so session cookies are strictly
// first-party across desktop and mobile browsers (even with third-party cookies blocked).
export const API_URL = (configuredApiUrl || "/api/backend").replace(/\/+$/, "");

async function request(url, options) {
  let response;
  try {
    response = await fetch(url, options);
  } catch (error) {
    console.error("Backend request could not be completed:", error);
    throw new Error(
      "The backend request was blocked or did not respond. Check CORS settings and service status; the free-tier service may also be waking. Retry manually."
    );
  }

  return response;
}

async function responseJson(response) {
  if (response.status === 204) {
    if (!response.ok) {
      throw new Error(`Backend request failed (HTTP ${response.status}).`);
    }
    return null;
  }

  let data;
  try {
    data = await response.json();
  } catch {
    if (response.ok) {
      throw new Error(`Backend returned an invalid response (HTTP ${response.status}).`);
    }
    data = null;
  }

  if (!response.ok) {
    const error = new Error(
      data?.message || data?.error || `Backend request failed (HTTP ${response.status}).`
    );
    error.status = response.status;
    error.code = data?.code || null;
    error.retryAfterSeconds = data?.retryAfterSeconds
      || Number(response.headers.get("Retry-After"))
      || null;
    error.redirectHostname = typeof data?.redirectHostname === "string"
      ? data.redirectHostname
      : null;
    error.originalHostname = typeof data?.originalHostname === "string"
      ? data.originalHostname
      : null;
    error.blockedResourceHosts = Array.isArray(data?.blockedResourceHosts)
      ? data.blockedResourceHosts.filter((host) => typeof host === "string")
      : null;
    throw error;
  }

  return data;
}

export function formatRetryDuration(rawSeconds) {
  const totalSeconds = Math.max(1, Math.ceil(Number(rawSeconds) || 0));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts = [];
  if (hours > 0) parts.push(`${hours} ${hours === 1 ? "hour" : "hours"}`);
  if (minutes > 0) parts.push(`${minutes} ${minutes === 1 ? "minute" : "minutes"}`);
  if (seconds > 0 || parts.length === 0) {
    parts.push(`${seconds} ${seconds === 1 ? "second" : "seconds"}`);
  }
  if (parts.length === 1) return parts[0];
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts[0]}, ${parts[1]} and ${parts[2]}`;
}

export const ACCOUNT_SESSION_STORAGE_KEYS = [
  "auditurl",
  "auditId",
  "auditScore",
  "auditCounts",
  "auditTable",
  "auditFixes",
];

export function clearAccountClientState() {
  if (typeof window === "undefined") return;
  try {
    for (const key of ACCOUNT_SESSION_STORAGE_KEYS) {
      window.sessionStorage.removeItem(key);
    }
  } catch {
    // Ignore storage access failures in restricted browser contexts.
  }
}

export async function performLogout() {
  await fetchJson(`${API_URL}/logout`, {
    method: "POST",
    credentials: "include",
    cache: "no-store",
  });
  clearAccountClientState();
}

export async function getCsrfToken() {
  const response = await request(`${API_URL}/csrf-token`, {
    method: "GET",
    credentials: "include",
    cache: "no-store",
  });
  const data = await responseJson(response);
  if (typeof data?.csrfToken !== "string" || !data.csrfToken) {
    throw new Error("The backend did not provide a CSRF token.");
  }
  return data.csrfToken;
}

export async function fetchJson(url, options = {}) {
  const method = (options.method || "GET").toUpperCase();
  const requestOptions = { ...options };
  if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
    const headers = new Headers(options.headers || {});
    headers.set("X-CSRF-Token", await getCsrfToken());
    requestOptions.headers = headers;
    requestOptions.credentials = options.credentials || "include";
  }

  return responseJson(await request(url, requestOptions));
}
