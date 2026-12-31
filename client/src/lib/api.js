const configuredApiUrl = process.env.NEXT_PUBLIC_API_URL;
const fallbackApiUrl =
  process.env.NODE_ENV === "development"
    ? "http://localhost:3001"
    : "https://intelliaccess.onrender.com";

export const API_URL = (configuredApiUrl || fallbackApiUrl).replace(/\/+$/, "");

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
    throw error;
  }

  return data;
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
