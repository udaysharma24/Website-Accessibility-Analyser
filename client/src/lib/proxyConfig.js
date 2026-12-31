const ALLOWED_PATH_PATTERNS = [
  /^health$/,
  /^features$/,
  /^csrf-token$/,
  /^register$/,
  /^verify$/,
  /^verify\/[a-fA-F0-9]{1,128}$/,
  /^verification\/resend$/,
  /^login$/,
  /^logout$/,
  /^auth\/google$/,
  /^auth\/callback\/google$/,
  /^auth\/link\/reauth$/,
  /^auth\/google\/link$/,
  /^auth\/guest$/,
  /^urlinput$/,
  /^url_input$/,
  /^audit_access$/,
  /^analytics$/,
  /^analytics_back$/,
  /^analytics_data$/,
  /^analytics\/recommendations$/,
  /^domain-requests$/,
  /^admin\/domain-requests$/,
  /^admin\/domain-requests\/[1-9][0-9]*\/(?:approve|reject|revoke)$/,
];

const FORWARDED_REQUEST_HEADERS = [
  "accept",
  "content-type",
  "cookie",
  "origin",
  "referer",
  "user-agent",
  "x-csrf-token",
];

const FORWARDED_RESPONSE_HEADERS = [
  "allow",
  "content-type",
  "location",
  "retry-after",
];

function extractVerifiedClientIp(incomingHeaders) {
  const candidates = [
    incomingHeaders.get("x-vercel-forwarded-for"),
    incomingHeaders.get("x-real-ip"),
  ];
  for (const raw of candidates) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const first = raw.split(",")[0].trim();
    if (/^[0-9a-fA-F:.]{2,45}$/.test(first)) {
      return first;
    }
  }
  return null;
}

export function resolveBackendOrigin(env = process.env) {
  const isProduction = env.NODE_ENV === "production";
  const raw = (env.BACKEND_URL || env.API_PROXY_TARGET || "").trim()
    || (isProduction ? "https://intelliaccess.onrender.com" : "http://localhost:3001");

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("BACKEND_URL must be a valid absolute URL.");
  }

  if (parsed.username || parsed.password) {
    throw new Error("BACKEND_URL must not contain credentials.");
  }
  const isLoopback = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname.toLowerCase());
  if (isProduction && !isLoopback && parsed.protocol !== "https:") {
    throw new Error("BACKEND_URL must use HTTPS in production.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("BACKEND_URL must use HTTP or HTTPS.");
  }
  return parsed.origin;
}

export function validateAndJoinProxyPath(segments) {
  if (!Array.isArray(segments) || segments.length === 0) {
    return null;
  }
  for (const segment of segments) {
    if (
      typeof segment !== "string"
      || segment.length === 0
      || segment === "."
      || segment === ".."
      || /[\\/\u0000-\u001f\u007f]/.test(segment)
      || /%2f|%5c|%00/i.test(segment)
    ) {
      return null;
    }
  }
  const joined = segments.join("/");
  return ALLOWED_PATH_PATTERNS.some((pattern) => pattern.test(joined))
    ? joined
    : null;
}

export function sanitizeSetCookie(headerValue) {
  if (typeof headerValue !== "string") return "";
  return headerValue
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !/^domain=/i.test(part))
    .join("; ");
}

export function buildUpstreamHeaders(incomingHeaders, env = process.env) {
  const headers = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = incomingHeaders.get(name);
    if (value) {
      headers.set(name, value);
    }
  }
  const proxySecret = typeof env?.INTERNAL_PROXY_SECRET === "string"
    ? env.INTERNAL_PROXY_SECRET.trim()
    : "";
  if (proxySecret) {
    headers.set("x-intelliaccess-proxy-secret", proxySecret);
    const clientIp = extractVerifiedClientIp(incomingHeaders);
    if (clientIp) {
      headers.set("x-intelliaccess-client-ip", clientIp);
    }
  }
  return headers;
}

export function buildProxyResponseHeaders(upstreamHeaders) {
  const headers = new Headers();
  for (const name of FORWARDED_RESPONSE_HEADERS) {
    const value = upstreamHeaders.get(name);
    if (value) {
      headers.set(name, value);
    }
  }
  const cookies = typeof upstreamHeaders.getSetCookie === "function"
    ? upstreamHeaders.getSetCookie()
    : [];
  for (const cookie of cookies) {
    const sanitized = sanitizeSetCookie(cookie);
    if (sanitized) {
      headers.append("Set-Cookie", sanitized);
    }
  }
  headers.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
  headers.set("Pragma", "no-cache");
  headers.set("Vary", "Origin, Cookie");
  return headers;
}
