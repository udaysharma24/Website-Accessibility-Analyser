import assert from "node:assert/strict";
import { once } from "node:events";
import { Duplex } from "node:stream";
import { test } from "node:test";
import http from "node:http";
import net from "node:net";
import { startScannerProxy } from "../scannerProxy.js";

function createPinnedTestSocket(address) {
    const socket = new Duplex({
        read() {},
        write(chunk, _encoding, callback) {
            this.push(chunk);
            callback();
        }
    });
    Object.defineProperty(socket, "remoteAddress", { value: address.address });
    socket.setTimeout = () => socket;
    process.nextTick(() => socket.emit("connect"));
    return socket;
}

function createResettingTestSocket(address, { resetAfterConnect = false } = {}) {
    const socket = createPinnedTestSocket(address);
    if (resetAfterConnect) {
        socket.once("connect", () => {
            setImmediate(() => {
                socket.destroy(Object.assign(new Error("mock upstream reset"), {
                    code: "ECONNRESET"
                }));
            });
        });
    }
    return socket;
}

async function connectToProxy(proxyUrl, requestText) {
    const proxyAddress = new URL(proxyUrl);
    const socket = net.connect(Number(proxyAddress.port), proxyAddress.hostname);
    socket.on("error", () => {});
    await once(socket, "connect");
    socket.write(requestText);
    return socket;
}

function waitForClose(socket) {
    if (socket.destroyed) return Promise.resolve();
    return once(socket, "close");
}

function getProxyResponse(proxyUrl, targetUrl) {
    const proxyAddress = new URL(proxyUrl);
    return new Promise((resolve, reject) => {
        const request = http.request({
            hostname: proxyAddress.hostname,
            method: "GET",
            path: targetUrl,
            port: Number(proxyAddress.port),
            headers: { Host: new URL(targetUrl).host }
        }, (response) => {
            response.resume();
            response.once("end", () => resolve(response.statusCode));
        });
        request.once("error", reject);
        request.end();
    });
}

function readUntil(socket, condition, timeoutMs = 2000) {
    return new Promise((resolve, reject) => {
        let response = "";
        const timer = setTimeout(() => {
            socket.destroy();
            reject(new Error("Timed out waiting for the scanner proxy response."));
        }, timeoutMs);
        socket.on("data", (chunk) => {
            response += chunk.toString();
            if (condition(response)) {
                clearTimeout(timer);
                resolve(response);
            }
        });
        socket.once("error", (error) => {
            clearTimeout(timer);
            reject(error);
        });
    });
}

test("HTTPS CONNECT tunnels dial the validated pinned IPv4 destination", async (t) => {
    const connectedAddresses = [];
    const proxy = await startScannerProxy({
        approvedHosts: new Set(["approved.example.com"]),
        resolver: async (hostname) => {
            assert.equal(hostname, "approved.example.com");
            return [{ address: "93.184.216.34", family: 4 }];
        },
        connect: (address, port) => {
            connectedAddresses.push({ address: address.address, port });
            return createPinnedTestSocket(address);
        }
    });
    t.after(() => proxy.close());

    const client = await connectToProxy(
        proxy.url,
        "CONNECT approved.example.com:443 HTTP/1.1\r\nHost: approved.example.com:443\r\n\r\n"
    );
    t.after(() => client.destroy());
    const handshake = await readUntil(client, (response) => response.includes("\r\n\r\n"));
    assert.match(handshake, /^HTTP\/1\.1 200 Connection Established/);
    assert.deepEqual(connectedAddresses, [{ address: "93.184.216.34", port: 443 }]);

    client.write("pinned-tunnel");
    const echo = await readUntil(client, (response) => response.includes("pinned-tunnel"));
    assert.match(echo, /pinned-tunnel/);
});

test("HTTPS CONNECT validates IPv6 DNS answers and rejects mixed private answers before dialing", async (t) => {
    let dialCount = 0;
    const proxy = await startScannerProxy({
        approvedHosts: new Set(["approved.example.com", "rebinding.example.com"]),
        resolver: async (hostname) => hostname === "approved.example.com"
            ? [{ address: "2606:4700:4700::1111", family: 6 }]
            : [
                { address: "93.184.216.34", family: 4 },
                { address: "169.254.169.254", family: 4 }
            ],
        connect: (address) => {
            dialCount += 1;
            return createPinnedTestSocket(address);
        }
    });
    t.after(() => proxy.close());

    const ipv6Client = await connectToProxy(
        proxy.url,
        "CONNECT approved.example.com:443 HTTP/1.1\r\nHost: approved.example.com:443\r\n\r\n"
    );
    t.after(() => ipv6Client.destroy());
    const ipv6Response = await readUntil(
        ipv6Client,
        (response) => response.includes("\r\n\r\n")
    );
    assert.match(ipv6Response, /^HTTP\/1\.1 200 Connection Established/);

    const rebindingClient = await connectToProxy(
        proxy.url,
        "CONNECT rebinding.example.com:443 HTTP/1.1\r\nHost: rebinding.example.com:443\r\n\r\n"
    );
    t.after(() => rebindingClient.destroy());
    const rebindingResponse = await readUntil(
        rebindingClient,
        (response) => response.includes("\r\n\r\n")
    );
    assert.match(rebindingResponse, /^HTTP\/1\.1 400 Bad Request/);
    assert.equal(dialCount, 1);
});

test("proxy rejects unauthorized domains, unsafe ports, and DNS failures closed", async (t) => {
    const proxy = await startScannerProxy({
        approvedHosts: new Set([
            "approved.example.com",
            "connect-failure.example.com",
            "unresolved.example.com"
        ]),
        resolver: async (hostname) => {
            if (hostname === "connect-failure.example.com") {
                return [{ address: "93.184.216.34", family: 4 }];
            }
            throw new Error("simulated DNS failure");
        },
        connect: () => {
            throw new Error("must not connect");
        }
    });
    t.after(() => proxy.close());

    assert.equal(
        await getProxyResponse(proxy.url, "http://unapproved.example.com/"),
        403
    );
    assert.equal(
        await getProxyResponse(proxy.url, "http://unresolved.example.com/"),
        502
    );

    const client = await connectToProxy(
        proxy.url,
        "CONNECT unapproved.example.com:443 HTTP/1.1\r\nHost: unapproved.example.com:443\r\n\r\n"
    );
    t.after(() => client.destroy());
    const response = await readUntil(client, (value) => value.includes("\r\n\r\n"));
    assert.match(response, /^HTTP\/1\.1 403 Forbidden/);

    const dnsFailureClient = await connectToProxy(
        proxy.url,
        "CONNECT unresolved.example.com:443 HTTP/1.1\r\nHost: unresolved.example.com:443\r\n\r\n"
    );
    t.after(() => dnsFailureClient.destroy());
    const dnsFailureResponse = await readUntil(
        dnsFailureClient,
        (value) => value.includes("\r\n\r\n")
    );
    assert.match(dnsFailureResponse, /^HTTP\/1\.1 502 Bad Gateway/);

    const connectionFailureClient = await connectToProxy(
        proxy.url,
        "CONNECT connect-failure.example.com:443 HTTP/1.1\r\nHost: connect-failure.example.com:443\r\n\r\n"
    );
    t.after(() => connectionFailureClient.destroy());
    const connectionFailureResponse = await readUntil(
        connectionFailureClient,
        (value) => value.includes("\r\n\r\n")
    );
    assert.match(connectionFailureResponse, /^HTTP\/1\.1 502 Bad Gateway/);
});

test("a downstream disconnect during DNS resolution is cleaned up and proxy remains available", async (t) => {
    let releaseResolution;
    let signalResolutionStarted;
    const resolutionStarted = new Promise((resolve) => {
        signalResolutionStarted = resolve;
    });
    let dialCount = 0;
    const proxy = await startScannerProxy({
        approvedHosts: new Set(["approved.example.com"]),
        resolver: () => {
            signalResolutionStarted();
            return new Promise((resolve) => {
                releaseResolution = resolve;
            });
        },
        connect: () => {
            dialCount += 1;
            return createPinnedTestSocket({
                address: "93.184.216.34",
                family: 4
            });
        }
    });
    t.after(() => proxy.close());

    const client = await connectToProxy(
        proxy.url,
        "CONNECT approved.example.com:443 HTTP/1.1\r\nHost: approved.example.com:443\r\n\r\n"
    );
    await resolutionStarted;
    client.destroy(Object.assign(new Error("mock downstream reset"), {
        code: "ECONNRESET"
    }));
    await waitForClose(client);
    await new Promise((resolve) => setTimeout(resolve, 25));
    releaseResolution([{ address: "93.184.216.34", family: 4 }]);
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.equal(dialCount, 0);
    assert.equal(await getProxyResponse(proxy.url, "http://unapproved.example.com/"), 403);
    assert.equal(proxy.isReady(), true);
});

test("an upstream tunnel reset closes the client without taking down the proxy listener", async (t) => {
    const upstreamSockets = [];
    const proxy = await startScannerProxy({
        approvedHosts: new Set(["approved.example.com"]),
        resolver: async () => [{ address: "93.184.216.34", family: 4 }],
        connect: (address) => {
            const socket = createResettingTestSocket(address, { resetAfterConnect: true });
            upstreamSockets.push(socket);
            return socket;
        }
    });
    t.after(() => proxy.close());

    const client = await connectToProxy(
        proxy.url,
        "CONNECT approved.example.com:443 HTTP/1.1\r\nHost: approved.example.com:443\r\n\r\n"
    );
    t.after(() => client.destroy());
    const response = await readUntil(client, (value) =>
        value.includes("HTTP/1.1 200 Connection Established"));
    assert.match(response, /^HTTP\/1\.1 200 Connection Established/);
    await waitForClose(client);
    assert.equal(upstreamSockets[0].destroyed, true);

    assert.equal(await getProxyResponse(proxy.url, "http://unapproved.example.com/"), 403);
    assert.equal(proxy.isReady(), true);
});

test("proxy cleanup is idempotent and terminates active CONNECT sockets safely", async () => {
    const upstreamSockets = [];
    const proxy = await startScannerProxy({
        approvedHosts: new Set(["approved.example.com"]),
        resolver: async () => [{ address: "93.184.216.34", family: 4 }],
        connect: (address) => {
            const socket = createPinnedTestSocket(address);
            upstreamSockets.push(socket);
            return socket;
        }
    });

    const client = await connectToProxy(
        proxy.url,
        "CONNECT approved.example.com:443 HTTP/1.1\r\nHost: approved.example.com:443\r\n\r\n"
    );
    const handshake = await readUntil(client, (value) =>
        value.includes("HTTP/1.1 200 Connection Established"));
    assert.match(handshake, /^HTTP\/1\.1 200 Connection Established/);

    const firstClose = proxy.close();
    const repeatedClose = proxy.close();
    assert.equal(repeatedClose, firstClose);
    await Promise.all([firstClose, repeatedClose]);
    await waitForClose(client);
    assert.equal(upstreamSockets[0].destroyed, true);
});

test("an upstream socket reset during proxy shutdown is handled without leaking sockets", async () => {
    let upstreamSocket;
    const proxy = await startScannerProxy({
        approvedHosts: new Set(["approved.example.com"]),
        resolver: async () => [{ address: "93.184.216.34", family: 4 }],
        connect: (address) => {
            upstreamSocket = createPinnedTestSocket(address);
            return upstreamSocket;
        }
    });
    const client = await connectToProxy(
        proxy.url,
        "CONNECT approved.example.com:443 HTTP/1.1\r\nHost: approved.example.com:443\r\n\r\n"
    );
    await readUntil(client, (value) =>
        value.includes("HTTP/1.1 200 Connection Established"));

    upstreamSocket.destroy(Object.assign(new Error("mock reset during teardown"), {
        code: "ECONNRESET"
    }));
    await waitForClose(client);
    await proxy.close();
    assert.equal(upstreamSocket.destroyed, true);
    assert.equal(proxy.isReady(), false);
});
