import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";

const IPV4_BLOCKED_CIDRS = [
    "0.0.0.0/8",
    "10.0.0.0/8",
    "100.64.0.0/10",
    "127.0.0.0/8",
    "169.254.0.0/16",
    "172.16.0.0/12",
    "192.0.0.0/24",
    "192.0.2.0/24",
    "192.88.99.0/24",
    "192.168.0.0/16",
    "198.18.0.0/15",
    "198.51.100.0/24",
    "203.0.113.0/24",
    "224.0.0.0/4",
    "240.0.0.0/4"
];

const IPV6_BLOCKED_CIDRS = [
    "::/96",
    "64:ff9b::/96",
    "64:ff9b:1::/48",
    "100::/64",
    "2001::/23",
    "2001:db8::/32",
    "2002::/16",
    "3fff::/20",
    "fc00::/7",
    "fe80::/10",
    "ff00::/8"
];

const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export class UrlSecurityError extends Error {
    constructor(code, message, status = 400, details = null) {
        super(message);
        this.name = "UrlSecurityError";
        this.code = code;
        this.status = status;
        if (details && typeof details === "object") {
            this.details = details;
        }
    }
}

export class ScannerConfigurationError extends Error {
    constructor(message) {
        super(message);
        this.name = "ScannerConfigurationError";
        this.code = "SCANNER_NOT_READY";
        this.status = 503;
    }
}

function parseCidr(cidr, family) {
    const [address, prefixText] = cidr.split("/");
    const prefix = Number(prefixText);
    const value = family === 4 ? ipv4ToBigInt(address) : ipv6ToBigInt(address);
    return { value, prefix, bits: family === 4 ? 32 : 128 };
}

function ipv4ToBigInt(address) {
    if (net.isIP(address) !== 4) {
        return null;
    }
    return address.split(".").reduce(
        (value, octet) => (value << 8n) | BigInt(Number(octet)),
        0n
    );
}

function ipv6ToBigInt(address) {
    let normalized = address.toLowerCase();
    if (normalized.includes(".")) {
        const lastColon = normalized.lastIndexOf(":");
        const ipv4Value = ipv4ToBigInt(normalized.slice(lastColon + 1));
        if (ipv4Value === null) {
            return null;
        }
        const firstHextet = Number((ipv4Value >> 16n) & 0xffffn).toString(16);
        const secondHextet = Number(ipv4Value & 0xffffn).toString(16);
        normalized = `${normalized.slice(0, lastColon + 1)}${firstHextet}:${secondHextet}`;
    }

    const halves = normalized.split("::");
    if (halves.length > 2) {
        return null;
    }
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
    const missingGroups = 8 - left.length - right.length;
    if ((halves.length === 1 && missingGroups !== 0)
        || (halves.length === 2 && missingGroups < 1)) {
        return null;
    }

    const groups = [
        ...left,
        ...Array(missingGroups).fill("0"),
        ...right
    ];
    if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) {
        return null;
    }
    return groups.reduce(
        (value, group) => (value << 16n) | BigInt(`0x${group}`),
        0n
    );
}

function isInCidr(value, cidr, family) {
    const { value: network, prefix, bits } = parseCidr(cidr, family);
    return (value >> BigInt(bits - prefix)) === (network >> BigInt(bits - prefix));
}

function isPublicIpv4(address) {
    const value = ipv4ToBigInt(address);
    return value !== null
        && !IPV4_BLOCKED_CIDRS.some((cidr) => isInCidr(value, cidr, 4));
}

function isPublicIpv6(address) {
    const value = ipv6ToBigInt(address);
    if (value === null || !isInCidr(value, "2000::/3", 6)) {
        return false;
    }
    return !IPV6_BLOCKED_CIDRS.some((cidr) => isInCidr(value, cidr, 6));
}

export function isPublicIp(address) {
    const normalizedAddress = typeof address === "string"
        ? address.replace(/^\[|\]$/g, "")
        : "";
    const family = net.isIP(normalizedAddress);
    if (family === 4) {
        return isPublicIpv4(normalizedAddress);
    }
    if (family === 6) {
        return isPublicIpv6(normalizedAddress);
    }
    return false;
}

export function areSameIpAddress(leftAddress, rightAddress) {
    const family = net.isIP(leftAddress);
    if (family === 0 || net.isIP(rightAddress) !== family) {
        return false;
    }
    return family === 4
        ? ipv4ToBigInt(leftAddress) === ipv4ToBigInt(rightAddress)
        : ipv6ToBigInt(leftAddress) === ipv6ToBigInt(rightAddress);
}

export function normalizeHttpUrl(input) {
    if (typeof input !== "string" || !input.trim()) {
        throw new UrlSecurityError("INVALID_URL", "Enter a valid website URL.");
    }

    let url;
    try {
        url = new URL(input.trim());
    } catch {
        throw new UrlSecurityError("INVALID_URL", "Enter a valid website URL.");
    }

    if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new UrlSecurityError(
            "UNSUPPORTED_URL_SCHEME",
            "Only HTTP and HTTPS website URLs can be scanned."
        );
    }
    if (url.username || url.password) {
        throw new UrlSecurityError(
            "URL_CREDENTIALS_NOT_ALLOWED",
            "Website URLs cannot contain username or password credentials."
        );
    }

    const hostname = canonicalHostname(url.hostname);
    const normalizedHostname = hostname;
    if (!normalizedHostname
        || normalizedHostname === "localhost"
        || normalizedHostname === "home.arpa"
        || [".localhost", ".local", ".internal", ".test", ".example", ".invalid", ".onion"]
            .some((suffix) => normalizedHostname.endsWith(suffix))) {
        throw new UrlSecurityError(
            "NON_PUBLIC_DESTINATION",
            "Only public website destinations can be scanned."
        );
    }

    url.hostname = hostname;
    url.hash = "";
    return url;
}

function canonicalHostname(hostname) {
    return hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.+$/, "");
}

export function isSafeRedirectHostname(hostname) {
    if (typeof hostname !== "string") {
        return false;
    }
    const normalized = canonicalHostname(hostname);
    if (!normalized
        || net.isIP(normalized)
        || normalized.length > 253
        || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(normalized)) {
        return false;
    }
    try {
        normalizeHttpUrl(`https://${normalized}/`);
        return true;
    } catch {
        return false;
    }
}

export function parseApprovedHosts(value) {
    if (typeof value !== "string" || !value.trim()) {
        throw new ScannerConfigurationError(
            "SCANNER_APPROVED_HOSTS must contain administrator-approved hostnames."
        );
    }

    const hosts = new Set();
    for (const entry of value.split(",")) {
        const candidate = entry.trim();
        if (!candidate || /[\/?#@:*]/.test(candidate)) {
            throw new ScannerConfigurationError(
                "SCANNER_APPROVED_HOSTS must contain plain hostnames without wildcards, ports, or paths."
            );
        }

        let hostname;
        try {
            hostname = canonicalHostname(new URL(`https://${candidate}/`).hostname);
        } catch {
            throw new ScannerConfigurationError(
                "SCANNER_APPROVED_HOSTS contains an invalid hostname."
            );
        }
        if (net.isIP(hostname)
            || hostname.length > 253
            || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(hostname)) {
            throw new ScannerConfigurationError(
                "SCANNER_APPROVED_HOSTS must contain valid DNS hostnames, not IP addresses."
            );
        }
        try {
            normalizeHttpUrl(`https://${hostname}/`);
        } catch {
            throw new ScannerConfigurationError(
                "SCANNER_APPROVED_HOSTS cannot contain local or reserved hostnames."
            );
        }
        hosts.add(hostname);
    }
    if (hosts.size === 0) {
        throw new ScannerConfigurationError(
            "SCANNER_APPROVED_HOSTS must contain administrator-approved hostnames."
        );
    }
    return hosts;
}

export function validateScannerUrl(input, approvedHosts) {
    const url = normalizeHttpUrl(input instanceof URL ? input.href : input);
    const hostname = canonicalHostname(url.hostname);

    if (!(approvedHosts instanceof Set) || approvedHosts.size === 0) {
        throw new ScannerConfigurationError(
            "Administrator-approved scanner hostnames are not configured."
        );
    }
    if (!approvedHosts.has(hostname)) {
        throw new UrlSecurityError(
            "DOMAIN_NOT_APPROVED",
            "This website is not approved for scanning. Contact an administrator.",
            403
        );
    }

    const expectedPort = url.protocol === "https:" ? "443" : "80";
    if (url.port && url.port !== expectedPort) {
        throw new UrlSecurityError(
            "DESTINATION_PORT_NOT_ALLOWED",
            "Only standard HTTP and HTTPS website ports can be scanned."
        );
    }
    return url;
}

export function createPinnedLookup(address) {
    if (!isPublicIp(address)) {
        throw new UrlSecurityError(
            "NON_PUBLIC_DESTINATION",
            "Only public website destinations can be scanned."
        );
    }
    const family = net.isIP(address);

    return (hostname, options, callback) => {
        if (typeof options === "function") {
            callback = options;
            options = {};
        }
        if (options?.family && options.family !== family) {
            return callback(new Error("The pinned destination has a different address family."));
        }
        if (options?.all) {
            return callback(null, [{ address, family }]);
        }
        return callback(null, address, family);
    };
}

export async function resolvePublicDestination(
    input,
    resolver = dnsLookup,
    approvedHosts
) {
    const url = validateScannerUrl(input, approvedHosts);
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const family = net.isIP(hostname);
    let addresses;

    if (family) {
        addresses = [{ address: hostname, family }];
    } else {
        try {
            addresses = await resolver(hostname, { all: true, verbatim: true });
        } catch {
            throw new UrlSecurityError(
                "DNS_RESOLUTION_FAILED",
                "The website hostname could not be resolved.",
                502
            );
        }
    }

    if (!Array.isArray(addresses) || addresses.length === 0) {
        throw new UrlSecurityError(
            "DNS_RESOLUTION_FAILED",
            "The website hostname did not resolve to a public address.",
            502
        );
    }
    if (addresses.some((entry) => !isPublicIp(entry?.address))) {
        throw new UrlSecurityError(
            "NON_PUBLIC_DESTINATION",
            "The website resolves to a non-public network address."
        );
    }

    return { url, addresses, pinnedAddress: addresses[0] };
}

function requestPinnedDestination(url, address, timeoutMs) {
    return new Promise((resolve, reject) => {
        const hostname = url.hostname.replace(/^\[|\]$/g, "");
        const lookup = createPinnedLookup(address.address);
        const transport = url.protocol === "https:" ? https : http;
        const agent = new transport.Agent({ lookup, keepAlive: false });
        let settled = false;
        let request;
        const finish = (error, result) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            agent.destroy();
            if (error) {
                reject(error);
            } else {
                resolve(result);
            }
        };
        const timer = setTimeout(() => {
            const error = new Error("The website request timed out.");
            error.code = "URL_FETCH_TIMEOUT";
            request?.destroy(error);
        }, timeoutMs);

        try {
            request = transport.request({
                protocol: url.protocol,
                hostname,
                port: url.port || undefined,
                method: "GET",
                path: `${url.pathname}${url.search}`,
                headers: { Host: url.host },
                servername: url.protocol === "https:" && !net.isIP(hostname)
                    ? hostname
                    : undefined,
                agent,
                lookup
            }, (response) => {
                const result = {
                    statusCode: response.statusCode || 0,
                    location: response.headers.location
                };
                response.destroy();
                finish(null, result);
            });
            request.on("error", (error) => finish(error));
            request.end();
        } catch (error) {
            finish(error);
        }
    });
}

export async function fetchPublicUrl(input, {
    resolver = dnsLookup,
    request = requestPinnedDestination,
    timeoutMs = 15000,
    maxRedirects = MAX_REDIRECTS,
    approvedHosts
} = {}) {
    const initialUrl = validateScannerUrl(input, approvedHosts);
    let currentUrl = initialUrl;
    let redirects = 0;

    while (true) {
        const destination = await resolvePublicDestination(currentUrl, resolver, approvedHosts);
        const response = await request(
            destination.url,
            destination.pinnedAddress,
            timeoutMs
        );
        if (!REDIRECT_STATUSES.has(response.statusCode) || !response.location) {
            return {
                statusCode: response.statusCode,
                url: initialUrl.href,
                finalUrl: destination.url.href,
                redirects
            };
        }
        if (redirects >= maxRedirects) {
            throw new UrlSecurityError(
                "TOO_MANY_REDIRECTS",
                "The website redirected too many times.",
                502
            );
        }

        let redirectedUrl;
        try {
            redirectedUrl = new URL(response.location, destination.url);
        } catch {
            throw new UrlSecurityError(
                "INVALID_REDIRECT",
                "The website returned an invalid redirect.",
                502
            );
        }
        try {
            currentUrl = validateScannerUrl(redirectedUrl.href, approvedHosts);
        } catch (error) {
            if (error instanceof UrlSecurityError && error.code === "DOMAIN_NOT_APPROVED") {
                const redirectHostname = canonicalHostname(redirectedUrl.hostname);
                const originalHostname = canonicalHostname(destination.url.hostname);
                if (isSafeRedirectHostname(redirectHostname)) {
                    throw new UrlSecurityError(
                        "REDIRECT_NOT_APPROVED",
                        `This website redirected to ${redirectHostname}, which is not approved for scanning. Request domain approval for ${redirectHostname} before scanning.`,
                        403,
                        { redirectHostname, originalHostname }
                    );
                }
            }
            throw error;
        }
        redirects += 1;
    }
}

export function createBrowserRequestHandler({
    approvedHosts,
    targetHosts = approvedHosts,
    resourceHosts = approvedHosts,
    maxRedirects = MAX_REDIRECTS,
    onBlocked = null
} = {}) {
    return async (request) => {
        if (request.isInterceptResolutionHandled?.()) {
            return;
        }
        const isNavigation = request.isNavigationRequest?.() === true;
        const frame = isNavigation ? request.frame?.() : null;
        const isMainFrameNavigation = isNavigation
            && (!frame
                || typeof frame.parentFrame !== "function"
                || frame.parentFrame() === null);
        try {
            if (request.redirectChain().length > maxRedirects) {
                throw new UrlSecurityError(
                    "TOO_MANY_REDIRECTS",
                    "The website redirected too many times."
                );
            }
            validateScannerUrl(
                request.url(),
                isMainFrameNavigation ? targetHosts : resourceHosts
            );
            if (!request.isInterceptResolutionHandled?.()) {
                await request.continue();
            }
        } catch (error) {
            if (typeof onBlocked === "function") {
                try {
                    onBlocked({
                        url: request.url(),
                        isMainFrameNavigation,
                        code: error?.code || "REQUEST_BLOCKED"
                    });
                } catch {
                    // Never allow diagnostics hooks to interfere with abort enforcement.
                }
            }
            if (!request.isInterceptResolutionHandled?.()) {
                await request.abort("blockedbyclient").catch(() => {});
            }
        }
    };
}

export function createScannerLaunchOptions(proxyAddress, platform = process.platform) {
    let proxyUrl;
    if (!proxyAddress) {
        throw new ScannerConfigurationError(
            "The internal scanner proxy is not ready."
        );
    }

    if (proxyAddress) {
        try {
            proxyUrl = new URL(proxyAddress);
        } catch {
            throw new ScannerConfigurationError("The configured scanner egress proxy URL is invalid.");
        }
        if (proxyUrl.protocol !== "http:"
            || proxyUrl.hostname !== "127.0.0.1"
            || !proxyUrl.port
            || proxyUrl.username
            || proxyUrl.password
            || proxyUrl.pathname !== "/"
            || proxyUrl.search
            || proxyUrl.hash) {
            throw new ScannerConfigurationError(
                "The scanner proxy must be a loopback HTTP origin without credentials or a path."
            );
        }
    }

    const args = [
        "--disable-quic",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"
    ];
    if (platform !== "win32") {
        args.push("--disable-dev-shm-usage");
    }
    if (proxyUrl) {
        args.push(
            `--proxy-server=${proxyUrl.origin}`,
            "--proxy-bypass-list=<-loopback>"
        );
    }

    return { args, headless: true };
}
