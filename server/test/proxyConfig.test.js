import assert from "node:assert/strict";
import { test } from "node:test";
import {
    buildProxyResponseHeaders,
    buildUpstreamHeaders,
    resolveBackendOrigin,
    sanitizeSetCookie,
    validateAndJoinProxyPath
} from "../../client/src/lib/proxyConfig.js";

test("proxy path allowlist accepts only valid IntelliAccess API routes", () => {
    for (const segments of [
        ["health"],
        ["features"],
        ["csrf-token"],
        ["login"],
        ["logout"],
        ["register"],
        ["verify"],
        ["verify", "a".repeat(64)],
        ["verification", "resend"],
        ["auth", "google"],
        ["auth", "callback", "google"],
        ["auth", "link", "reauth"],
        ["auth", "google", "link"],
        ["auth", "guest"],
        ["urlinput"],
        ["url_input"],
        ["audit_access"],
        ["analytics"],
        ["analytics_back"],
        ["analytics_data"],
        ["analytics", "recommendations"],
        ["domain-requests"],
        ["admin", "domain-requests"],
        ["admin", "domain-requests", "42", "approve"],
        ["admin", "domain-requests", "42", "reject"],
        ["admin", "domain-requests", "42", "revoke"]
    ]) {
        assert.equal(validateAndJoinProxyPath(segments), segments.join("/"));
    }

    for (const bad of [
        [],
        ["env-test"],
        ["..", "etc", "passwd"],
        ["admin", "domain-requests", "abc", "approve"],
        ["admin", "domain-requests", "1", "delete"],
        ["http:", "", "evil.example"],
        ["auth", "google%2f..%2fadmin"],
        ["login\\evil"],
        ["login%00"]
    ]) {
        assert.equal(validateAndJoinProxyPath(bad), null, `should reject ${JSON.stringify(bad)}`);
    }
});

test("resolveBackendOrigin enforces HTTPS in production and rejects credentials", () => {
    assert.equal(
        resolveBackendOrigin({ NODE_ENV: "production" }),
        "https://intelliaccess.onrender.com"
    );
    assert.equal(
        resolveBackendOrigin({ NODE_ENV: "development" }),
        "http://localhost:3001"
    );
    assert.equal(
        resolveBackendOrigin({ NODE_ENV: "production", BACKEND_URL: "http://localhost:3001" }),
        "http://localhost:3001"
    );
    assert.throws(
        () => resolveBackendOrigin({ NODE_ENV: "production", BACKEND_URL: "http://insecure.example" }),
        /HTTPS/
    );
    assert.throws(
        () => resolveBackendOrigin({ NODE_ENV: "production", BACKEND_URL: "https://user:pass@backend.example" }),
        /credentials/
    );
});

test("proxy header forwarding preserves CSRF/cookie/origin headers and strips hop-by-hop/Domain", () => {
    const incoming = new Headers({
        "Content-Type": "application/json",
        "Cookie": "connect.sid=s%3Aabc",
        "Origin": "https://intelliaccess.vercel.app",
        "X-CSRF-Token": "csrf-123",
        "Host": "intelliaccess.vercel.app",
        "Accept-Encoding": "gzip, deflate, br",
        "Connection": "keep-alive",
        "X-Spoofed-Header": "must-not-forward"
    });
    const upstream = buildUpstreamHeaders(incoming);
    assert.equal(upstream.get("origin"), "https://intelliaccess.vercel.app");
    assert.equal(upstream.get("cookie"), "connect.sid=s%3Aabc");
    assert.equal(upstream.get("x-csrf-token"), "csrf-123");
    assert.equal(upstream.get("content-type"), "application/json");
    assert.equal(upstream.get("host"), null);
    assert.equal(upstream.get("accept-encoding"), null);
    assert.equal(upstream.get("connection"), null);
    assert.equal(upstream.get("x-spoofed-header"), null);

    assert.equal(
        sanitizeSetCookie("connect.sid=s%3Axyz; Domain=intelliaccess.onrender.com; Path=/; HttpOnly; Secure; SameSite=Lax"),
        "connect.sid=s%3Axyz; Path=/; HttpOnly; Secure; SameSite=Lax"
    );

    const rawResponseHeaders = new Headers({
        "Content-Type": "application/json",
        "Location": "https://accounts.google.com/o/oauth2/v2/auth",
        "Content-Encoding": "gzip",
        "Cache-Control": "public, max-age=3600"
    });
    rawResponseHeaders.append(
        "Set-Cookie",
        "connect.sid=s%3Aone; Domain=intelliaccess.onrender.com; Path=/; HttpOnly; Secure; SameSite=Lax"
    );
    rawResponseHeaders.append("Set-Cookie", "second=two; Path=/; HttpOnly");

    const proxied = buildProxyResponseHeaders(rawResponseHeaders);
    assert.equal(proxied.get("location"), "https://accounts.google.com/o/oauth2/v2/auth");
    assert.equal(proxied.get("content-encoding"), null);
    assert.equal(proxied.get("cache-control"), "no-store, no-cache, must-revalidate, private");
    assert.equal(proxied.get("pragma"), "no-cache");
    assert.equal(proxied.get("vary"), "Origin, Cookie");
    assert.deepEqual(proxied.getSetCookie(), [
        "connect.sid=s%3Aone; Path=/; HttpOnly; Secure; SameSite=Lax",
        "second=two; Path=/; HttpOnly"
    ]);
});

test("buildUpstreamHeaders attaches verified client IP only when INTERNAL_PROXY_SECRET is set", () => {
    const incoming = new Headers({
        "X-Vercel-Forwarded-For": "203.0.113.10",
        "X-IntelliAccess-Proxy-Secret": "attacker-spoof",
        "X-IntelliAccess-Client-IP": "198.51.100.9"
    });
    const withoutSecret = buildUpstreamHeaders(incoming, {});
    assert.equal(withoutSecret.get("x-intelliaccess-proxy-secret"), null);
    assert.equal(withoutSecret.get("x-intelliaccess-client-ip"), null);

    const withSecret = buildUpstreamHeaders(incoming, { INTERNAL_PROXY_SECRET: "shared-secret" });
    assert.equal(withSecret.get("x-intelliaccess-proxy-secret"), "shared-secret");
    assert.equal(withSecret.get("x-intelliaccess-client-ip"), "203.0.113.10");
});
