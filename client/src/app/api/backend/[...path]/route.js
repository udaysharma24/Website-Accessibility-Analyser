import {
  buildProxyResponseHeaders,
  buildUpstreamHeaders,
  resolveBackendOrigin,
  validateAndJoinProxyPath,
} from "@/lib/proxyConfig";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const UPSTREAM_TIMEOUT_MS = 180000;
const MAX_PROXY_RESPONSE_BYTES = 4 * 1024 * 1024;

function jsonError(status, code, message) {
  return new Response(JSON.stringify({ code, message }), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store, no-cache, must-revalidate, private",
      Pragma: "no-cache",
    },
  });
}

async function proxyRequest(request, context) {
  const resolvedParams = await context.params;
  const targetPath = validateAndJoinProxyPath(resolvedParams?.path);
  if (!targetPath) {
    return jsonError(
      404,
      "PROXY_ROUTE_NOT_FOUND",
      "The requested API endpoint does not exist."
    );
  }

  let backendOrigin;
  try {
    backendOrigin = resolveBackendOrigin(process.env);
  } catch (error) {
    console.error("Invalid backend proxy configuration:", error.message);
    return jsonError(
      500,
      "PROXY_CONFIGURATION_ERROR",
      "The API proxy is not configured correctly."
    );
  }

  const incomingUrl = new URL(request.url);
  const upstreamUrl = `${backendOrigin}/${targetPath}${incomingUrl.search}`;
  const method = request.method.toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD";

  let upstreamResponse;
  let responseBody = null;
  let noBodyStatus = false;
  try {
    const body = hasBody ? await request.arrayBuffer() : undefined;
    const signal = AbortSignal.timeout(UPSTREAM_TIMEOUT_MS);
    upstreamResponse = await fetch(upstreamUrl, {
      method,
      headers: buildUpstreamHeaders(request.headers, process.env),
      body: hasBody && body.byteLength > 0 ? body : undefined,
      redirect: "manual",
      cache: "no-store",
      signal,
    });
    noBodyStatus = upstreamResponse.status === 204
      || upstreamResponse.status === 304
      || method === "HEAD";
    if (!noBodyStatus) {
      const declaredLength = Number(upstreamResponse.headers.get("content-length"));
      if (Number.isFinite(declaredLength) && declaredLength > MAX_PROXY_RESPONSE_BYTES) {
        await upstreamResponse.body?.cancel().catch(() => {});
        return jsonError(
          502,
          "PROXY_RESPONSE_TOO_LARGE",
          "The backend response exceeded the proxy size limit."
        );
      }
      responseBody = await upstreamResponse.arrayBuffer();
      if (responseBody.byteLength > MAX_PROXY_RESPONSE_BYTES) {
        return jsonError(
          502,
          "PROXY_RESPONSE_TOO_LARGE",
          "The backend response exceeded the proxy size limit."
        );
      }
    }
  } catch (error) {
    const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
    return jsonError(
      timedOut ? 504 : 502,
      timedOut ? "PROXY_UPSTREAM_TIMEOUT" : "PROXY_UPSTREAM_UNAVAILABLE",
      timedOut
        ? "The backend service did not respond in time. Please retry."
        : "The backend service is temporarily unavailable or waking up. Please retry."
    );
  }

  const responseHeaders = buildProxyResponseHeaders(upstreamResponse.headers);

  return new Response(noBodyStatus ? null : responseBody, {
    status: upstreamResponse.status,
    headers: responseHeaders,
  });
}

export async function GET(request, context) {
  return proxyRequest(request, context);
}

export async function POST(request, context) {
  return proxyRequest(request, context);
}

export async function PUT(request, context) {
  return proxyRequest(request, context);
}

export async function DELETE(request, context) {
  return proxyRequest(request, context);
}

export async function OPTIONS(request, context) {
  return proxyRequest(request, context);
}

export async function HEAD(request, context) {
  return proxyRequest(request, context);
}
