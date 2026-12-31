import assert from "node:assert/strict";
import { test } from "node:test";
import {
    createBrowserRequestHandler,
    createPinnedLookup,
    createScannerLaunchOptions,
    fetchPublicUrl,
    isPublicIp,
    normalizeHttpUrl,
    parseApprovedHosts,
    resolvePublicDestination,
    ScannerConfigurationError,
    UrlSecurityError,
    validateScannerUrl
} from "../urlSecurity.js";

const publicResolver = async () => [{ address: "93.184.216.34", family: 4 }];
const approvedHosts = new Set([
    "example.com",
    "www.example.com",
    "mixed.example.com",
    "empty.example.com",
    "unresolved.example.com",
    "first.example.com",
    "second.example.com"
]);

test("public-address classification rejects special IPv4 and IPv6 destinations", () => {
    for (const address of [
        "0.0.0.0",
        "10.1.2.3",
        "100.64.0.1",
        "127.0.0.1",
        "169.254.1.2",
        "172.20.1.2",
        "192.0.2.1",
        "192.168.1.1",
        "198.18.0.1",
        "224.0.0.1",
        "240.0.0.1",
        "::",
        "::1",
        "::ffff:127.0.0.1",
        "64:ff9b::a00:1",
        "2001:db8::1",
        "2002::1",
        "3fff::1",
        "fc00::1",
        "fe80::1",
        "ff02::1"
    ]) {
        assert.equal(isPublicIp(address), false, `${address} must be blocked`);
    }

    assert.equal(isPublicIp("8.8.8.8"), true);
    assert.equal(isPublicIp("2606:4700:4700::1111"), true);
});

test("URL normalization rejects credentials, unsupported schemes, and non-public hostnames", () => {
    assert.equal(normalizeHttpUrl(" HTTPS://Example.com/path#section ").href, "https://example.com/path");
    for (const url of [
        "file:///etc/passwd",
        "ftp://example.com/",
        "https://user:password@example.com/",
        "http://localhost/",
        "http://anything.localhost/",
        "http://service.internal/"
    ]) {
        assert.throws(() => normalizeHttpUrl(url), UrlSecurityError, url);
    }
});

test("approved host configuration is exact and rejects wildcard/lookalike domains", () => {
    const hosts = parseApprovedHosts("Example.com, www.example.com");
    assert.deepEqual([...hosts], ["example.com", "www.example.com"]);
    assert.equal(validateScannerUrl("https://example.com/", hosts).hostname, "example.com");

    for (const url of [
        "https://sub.example.com/",
        "https://example.com.attacker.com/",
        "https://example.com:8443/"
    ]) {
        assert.throws(() => validateScannerUrl(url, hosts), UrlSecurityError, url);
    }
    assert.throws(
        () => parseApprovedHosts("*.example.com"),
        ScannerConfigurationError
    );
    assert.throws(
        () => parseApprovedHosts("127.0.0.1"),
        ScannerConfigurationError
    );
    assert.throws(
        () => parseApprovedHosts("service.internal"),
        ScannerConfigurationError
    );
});

test("DNS validation rejects a hostname if any answer is non-public", async () => {
    await assert.rejects(
        resolvePublicDestination("https://mixed.example.com", async () => [
            { address: "93.184.216.34", family: 4 },
            { address: "10.0.0.8", family: 4 }
        ], approvedHosts),
        { code: "NON_PUBLIC_DESTINATION" }
    );
    await assert.rejects(
        resolvePublicDestination("https://empty.example.com", async () => [], approvedHosts),
        { code: "DNS_RESOLUTION_FAILED" }
    );
    await assert.rejects(
        resolvePublicDestination("https://unresolved.example.com", async () => {
            throw new Error("mock DNS failure");
        }, approvedHosts),
        { code: "DNS_RESOLUTION_FAILED" }
    );
});

test("non-canonical numeric IPv4 URLs are normalized and blocked", async () => {
    await assert.rejects(
        resolvePublicDestination("http://127.1/", undefined, new Set(["127.0.0.1"])),
        { code: "NON_PUBLIC_DESTINATION" }
    );
});

test("pinned lookup returns only the address that passed validation", async () => {
    const destination = await resolvePublicDestination(
        "https://example.com/",
        publicResolver,
        approvedHosts
    );
    const lookup = createPinnedLookup(destination.pinnedAddress.address);

    const result = await new Promise((resolve, reject) => {
        lookup("example.com", { all: true }, (error, addresses) => {
            if (error) reject(error);
            else resolve(addresses);
        });
    });

    assert.deepEqual(result, [{ address: "93.184.216.34", family: 4 }]);
});

test("Node fetch transport pins each validated destination and revalidates public redirects", async () => {
    const resolvedHosts = [];
    const resolver = async (hostname) => {
        resolvedHosts.push(hostname);
        return [{ address: hostname === "example.com" ? "93.184.216.34" : "1.1.1.1", family: 4 }];
    };
    const connectedAddresses = [];
    const responses = [
        { statusCode: 302, location: "https://www.example.com/audit" },
        { statusCode: 200, location: undefined }
    ];
    const result = await fetchPublicUrl("https://example.com/", {
        resolver,
        approvedHosts,
        request: async (_url, pinnedAddress) => {
            connectedAddresses.push(pinnedAddress.address);
            return responses.shift();
        }
    });

    assert.deepEqual(resolvedHosts, ["example.com", "www.example.com"]);
    assert.deepEqual(connectedAddresses, ["93.184.216.34", "1.1.1.1"]);
    assert.equal(result.statusCode, 200);
    assert.equal(result.redirects, 1);
    assert.equal(result.url, "https://example.com/");
    assert.equal(result.finalUrl, "https://www.example.com/audit");
});

test("Node fetch rejects private redirect targets before making a second request", async () => {
    let requestCount = 0;
    await assert.rejects(
        fetchPublicUrl("https://example.com/", {
            resolver: publicResolver,
            request: async () => {
                requestCount += 1;
                return { statusCode: 302, location: "http://[::1]/private" };
            },
            approvedHosts: new Set(["example.com", "::1"])
        }),
        { code: "NON_PUBLIC_DESTINATION" }
    );
    assert.equal(requestCount, 1);
});

test("Node preflight rejects redirects to domains outside the administrator allowlist", async () => {
    let requestCount = 0;
    await assert.rejects(
        fetchPublicUrl("https://example.com/", {
            resolver: publicResolver,
            approvedHosts,
            request: async () => {
                requestCount += 1;
                return { statusCode: 302, location: "https://example.com.attacker.com/" };
            }
        }),
        (error) => {
            assert.equal(error.code, "REDIRECT_NOT_APPROVED");
            assert.equal(error.status, 403);
            assert.equal(error.details?.redirectHostname, "example.com.attacker.com");
            assert.equal(error.details?.originalHostname, "example.com");
            return true;
        }
    );
    assert.equal(requestCount, 1);
});

test("approved apex hostname redirecting to unauthorized www hostname returns REDIRECT_NOT_APPROVED", async () => {
    let requestCount = 0;
    await assert.rejects(
        fetchPublicUrl("https://example.com/", {
            resolver: publicResolver,
            approvedHosts: new Set(["example.com"]),
            request: async () => {
                requestCount += 1;
                return { statusCode: 301, location: "https://www.example.com/" };
            }
        }),
        (error) => {
            assert.equal(error.code, "REDIRECT_NOT_APPROVED");
            assert.equal(error.status, 403);
            assert.equal(error.details?.redirectHostname, "www.example.com");
            assert.equal(error.details?.originalHostname, "example.com");
            assert.match(error.message, /www\.example\.com/);
            return true;
        }
    );
    assert.equal(requestCount, 1);
});

test("browser request interception reports blocked redirects and subresources via onBlocked", async () => {
    const blocked = [];
    const handler = createBrowserRequestHandler({
        targetHosts: new Set(["site.example.com"]),
        resourceHosts: new Set(["site.example.com"]),
        onBlocked: (entry) => blocked.push(entry)
    });
    const makeRequest = (url, mainFrame) => {
        const request = {
            redirectChain: () => [],
            url: () => url,
            isInterceptResolutionHandled: () => false,
            isNavigationRequest: () => mainFrame,
            frame: () => ({ parentFrame: () => null }),
            continue: async () => { request.continued = true; },
            abort: async () => { request.aborted = true; }
        };
        return request;
    };

    const redirectReq = makeRequest("https://www.site.example.com/", true);
    const resourceReq = makeRequest("https://cdn.example.net/app.js", false);
    await handler(redirectReq);
    await handler(resourceReq);

    assert.equal(redirectReq.aborted, true);
    assert.equal(resourceReq.aborted, true);
    assert.deepEqual(blocked, [
        {
            url: "https://www.site.example.com/",
            isMainFrameNavigation: true,
            code: "DOMAIN_NOT_APPROVED"
        },
        {
            url: "https://cdn.example.net/app.js",
            isMainFrameNavigation: false,
            code: "DOMAIN_NOT_APPROVED"
        }
    ]);
});

test("Node fetch enforces a finite redirect limit", async () => {
    await assert.rejects(
        fetchPublicUrl("https://example.com/", {
            resolver: publicResolver,
            approvedHosts,
            maxRedirects: 1,
            request: async () => ({ statusCode: 302, location: "https://example.com/next" })
        }),
        { code: "TOO_MANY_REDIRECTS" }
    );
});

test("browser request interception continues only for approved origins", async () => {
    const handler = createBrowserRequestHandler({ approvedHosts });
    const allowed = {
        redirectChain: () => [],
        url: () => "https://example.com/page",
        isInterceptResolutionHandled: () => false,
        continue: async () => { allowed.continued = true; },
        abort: async () => { allowed.aborted = true; }
    };
    await handler(allowed);
    assert.equal(allowed.continued, true);

    const blocked = {
        ...allowed,
        continued: false,
        aborted: false,
        url: () => "http://169.254.169.254/",
        continue: async () => { blocked.continued = true; },
        abort: async () => { blocked.aborted = true; }
    };
    await handler(blocked);
    assert.equal(blocked.continued, false);
    assert.equal(blocked.aborted, true);

    const unauthorizedSubresource = {
        ...allowed,
        continued: false,
        aborted: false,
        url: () => "https://example.com.attacker.com/script.js",
        continue: async () => { unauthorizedSubresource.continued = true; },
        abort: async () => { unauthorizedSubresource.aborted = true; }
    };
    await handler(unauthorizedSubresource);
    assert.equal(unauthorizedSubresource.continued, false);
    assert.equal(unauthorizedSubresource.aborted, true);
});

test("main-frame navigations require a target grant while resources require a resource grant", async () => {
    const handler = createBrowserRequestHandler({
        targetHosts: new Set(["site.example.com"]),
        resourceHosts: new Set(["site.example.com", "cdn.example.net"])
    });
    const makeRequest = (url, mainFrame) => {
        const request = {
            redirectChain: () => [],
            url: () => url,
            isInterceptResolutionHandled: () => false,
            isNavigationRequest: () => mainFrame,
            frame: () => ({ parentFrame: () => null }),
            continue: async () => { request.continued = true; },
            abort: async () => { request.aborted = true; }
        };
        return request;
    };
    const request = makeRequest("https://cdn.example.net/", true);
    await handler(request);
    assert.equal(request.continued, undefined);
    assert.equal(request.aborted, true);

    const detachedMainFrame = makeRequest("https://cdn.example.net/", true);
    detachedMainFrame.frame = () => null;
    await handler(detachedMainFrame);
    assert.equal(detachedMainFrame.continued, undefined);
    assert.equal(detachedMainFrame.aborted, true);

    const resource = makeRequest("https://cdn.example.net/app.js", false);
    await handler(resource);
    assert.equal(resource.continued, true);
    assert.equal(resource.aborted, undefined);

    const unauthorizedResource = makeRequest("https://third-party.example.org/pixel", false);
    await handler(unauthorizedResource);
    assert.equal(unauthorizedResource.continued, undefined);
    assert.equal(unauthorizedResource.aborted, true);
});

test("browser request interception blocks requests beyond the redirect limit", async () => {
    const handler = createBrowserRequestHandler({ resolver: publicResolver, maxRedirects: 1 });
    const request = {
        redirectChain: () => [{}, {}],
        url: () => "https://example.com/redirected",
        isInterceptResolutionHandled: () => false,
        continue: async () => { request.continued = true; },
        abort: async () => { request.aborted = true; }
    };

    await handler(request);
    assert.equal(request.continued, undefined);
    assert.equal(request.aborted, true);
});

test("scanner launch fails closed until the loopback proxy is ready", () => {
    assert.throws(
        () => createScannerLaunchOptions(null, "linux"),
        ScannerConfigurationError
    );
});

test("scanner launch keeps Chromium sandbox enabled and configures proxy bypass safely", () => {
    const development = createScannerLaunchOptions("http://127.0.0.1:43125", "win32");
    assert.equal(development.args.some((arg) => arg.includes("no-sandbox")), false);
    assert.equal(development.args.includes("--disable-dev-shm-usage"), false);
    assert.ok(development.args.includes(
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"
    ));

    const production = createScannerLaunchOptions("http://127.0.0.1:43125", "linux");
    assert.equal(production.args.some((arg) => arg.includes("no-sandbox")), false);
    assert.ok(production.args.includes("--proxy-server=http://127.0.0.1:43125"));
    assert.ok(production.args.includes("--proxy-bypass-list=<-loopback>"));
    assert.ok(production.args.includes(
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"
    ));
});

test("scanner proxy configuration rejects credentials and path-based proxy URLs", () => {
    for (const proxyUrl of [
        "http://user:secret@proxy.example:8080",
        "https://127.0.0.1:8080",
        "http://127.0.0.1:8080/path",
        "http://127.0.0.1"
    ]) {
        assert.throws(
            () => createScannerLaunchOptions(proxyUrl, "linux"),
            ScannerConfigurationError
        );
    }
});
