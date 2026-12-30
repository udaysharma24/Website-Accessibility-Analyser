import http from "node:http";
import net from "node:net";
import {
    areSameIpAddress,
    isPublicIp,
    resolvePublicDestination,
    validateScannerUrl
} from "./urlSecurity.js";

const PROXY_TIMEOUT_MS = 20000;
const DNS_TIMEOUT_MS = 10000;

async function resolveProxyDestination(url, resolver, approvedHosts) {
    let timer;
    try {
        return await Promise.race([
            resolvePublicDestination(url, resolver, approvedHosts),
            new Promise((resolve, reject) => {
                timer = setTimeout(() => {
                    reject(Object.assign(new Error("Proxy DNS resolution timed out."), {
                        code: "DNS_RESOLUTION_TIMEOUT"
                    }));
                }, DNS_TIMEOUT_MS);
            })
        ]);
    } finally {
        clearTimeout(timer);
    }
}

function stripHopByHopHeaders(headers) {
    const result = { ...headers };
    const connectionHeaders = String(result.connection || "")
        .split(",")
        .map((header) => header.trim().toLowerCase())
        .filter(Boolean);

    for (const header of [
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "proxy-connection",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
        ...connectionHeaders
    ]) {
        delete result[header];
    }
    return result;
}

function sendProxyError(response, status, code, message) {
    if (response.destroyed || response.headersSent) {
        response.destroy();
        return;
    }
    const body = JSON.stringify({ code, message });
    response.writeHead(status, {
        "Cache-Control": "no-store",
        "Connection": "close",
        "Content-Length": Buffer.byteLength(body),
        "Content-Type": "application/json"
    });
    response.end(body);
}

function getErrorResponse(error) {
    if (error?.code === "DOMAIN_NOT_APPROVED") {
        return {
            status: 403,
            code: error.code,
            message: error.message
        };
    }
    if (error?.code === "DESTINATION_PORT_NOT_ALLOWED") {
        return {
            status: 403,
            code: error.code,
            message: error.message
        };
    }
    if (error?.status === 400) {
        return { status: 400, code: error.code || "INVALID_DESTINATION", message: error.message };
    }
    return {
        status: 502,
        code: error?.code || "SCANNER_PROXY_FAILED",
        message: "The approved website connection could not be established."
    };
}

function isProcessableProxyRequest(requestUrl, approvedHosts) {
    let url;
    try {
        url = validateScannerUrl(requestUrl, approvedHosts);
    } catch (error) {
        return { error };
    }
    if (url.protocol !== "http:") {
        return {
            error: Object.assign(new Error("Only HTTP proxy requests are supported outside CONNECT tunnels."), {
                code: "UNSUPPORTED_PROXY_PROTOCOL",
                status: 400
            })
        };
    }
    return { url };
}

export async function startScannerProxy({
    approvedHosts,
    resolver,
    connect = (address, port) => net.connect({
        host: address.address,
        port,
        family: address.family
    })
}) {
    if (!(approvedHosts instanceof Set) || approvedHosts.size === 0) {
        throw new TypeError("The scanner proxy requires administrator-approved hostnames.");
    }

    const handleHttpRequest = async (request, response) => {
        let upstreamRequest;
        let agent;
        const abortUpstream = () => {
            if (upstreamRequest && !upstreamRequest.destroyed) {
                upstreamRequest.destroy();
            }
        };
        request.on("error", abortUpstream);
        response.on("error", abortUpstream);
        const destination = isProcessableProxyRequest(request.url, approvedHosts);
        if (destination.error) {
            const failure = getErrorResponse(destination.error);
            sendProxyError(response, failure.status, failure.code, failure.message);
            return;
        }

        const url = destination.url;
        try {
            const resolved = await resolveProxyDestination(url, resolver, approvedHosts);
            if (request.aborted || response.destroyed) {
                return;
            }
            agent = new http.Agent({ keepAlive: false });
            const headers = stripHopByHopHeaders(request.headers);
            headers.host = url.host;
            headers.connection = "close";

            upstreamRequest = http.request({
                agent,
                family: resolved.pinnedAddress.family,
                headers,
                hostname: resolved.pinnedAddress.address,
                method: request.method,
                path: `${url.pathname}${url.search}`,
                port: 80
            }, (upstreamResponse) => {
                const failResponse = () => {
                    abortUpstream();
                    if (!response.destroyed) {
                        response.destroy();
                    }
                };
                upstreamResponse.on("error", failResponse);
                upstreamResponse.on("aborted", failResponse);
                upstreamResponse.on("close", () => {
                    if (!upstreamResponse.complete && !response.destroyed) {
                        response.destroy();
                    }
                });
                response.writeHead(
                    upstreamResponse.statusCode || 502,
                    stripHopByHopHeaders(upstreamResponse.headers)
                );
                upstreamResponse.pipe(response);
            });
            upstreamRequest.on("socket", (socket) => {
                const verifyPeer = () => {
                    if (!isPublicIp(socket.remoteAddress)
                        || !areSameIpAddress(
                            socket.remoteAddress,
                            resolved.pinnedAddress.address
                        )) {
                        upstreamRequest.destroy(new Error(
                            "The HTTP proxy connected to an unexpected destination IP."
                        ));
                    }
                };
                if (socket.connecting) {
                    socket.once("connect", verifyPeer);
                } else {
                    verifyPeer();
                }
            });
            upstreamRequest.setTimeout(PROXY_TIMEOUT_MS, () => {
                upstreamRequest.destroy(new Error("The proxy request timed out."));
            });
            upstreamRequest.on("error", (error) => {
                const failure = getErrorResponse(error);
                sendProxyError(response, failure.status, failure.code, failure.message);
            });
            request.on("aborted", abortUpstream);
            request.pipe(upstreamRequest);
            response.on("close", () => {
                if (!response.writableFinished) {
                    upstreamRequest.destroy();
                }
            });
        } catch (error) {
            const failure = getErrorResponse(error);
            sendProxyError(response, failure.status, failure.code, failure.message);
        } finally {
            if (agent) {
                response.once("close", () => agent.destroy());
                response.once("finish", () => agent.destroy());
            }
        }
    };

    const server = http.createServer((request, response) => {
        handleHttpRequest(request, response).catch((error) => {
            const failure = getErrorResponse(error);
            sendProxyError(response, failure.status, failure.code, failure.message);
        });
    });
    server.maxConnections = 64;
    server.headersTimeout = 10000;
    server.requestTimeout = PROXY_TIMEOUT_MS;
    server.keepAliveTimeout = 5000;
    const activeSockets = new Set();
    const activeTunnelSockets = new Set();
    server.on("connection", (socket) => {
        activeSockets.add(socket);
        socket.on("error", (error) => {
            if (!["ECONNRESET", "EPIPE"].includes(error.code)) {
                console.warn("Scanner proxy client socket failed:", error.code || "SOCKET_ERROR");
            }
            socket.destroy();
        });
        socket.once("close", () => activeSockets.delete(socket));
    });

    server.on("connect", (request, clientSocket, head) => {
        let upstreamSocket;
        let tunnelEstablished = false;
        let clientDisconnected = false;
        const closeUpstream = () => {
            clientDisconnected = true;
            if (upstreamSocket && !upstreamSocket.destroyed) {
                upstreamSocket.destroy();
            }
        };
        clientSocket.on("error", (error) => {
            if (!["ECONNRESET", "EPIPE"].includes(error.code)) {
                console.warn("Scanner proxy tunnel client failed:", error.code || "SOCKET_ERROR");
            }
            closeUpstream();
        });
        clientSocket.once("close", closeUpstream);
        clientSocket.once("end", closeUpstream);
        request.on("error", closeUpstream);
        request.on("aborted", closeUpstream);

        const handleConnect = async () => {
            try {
                const destinationUrl = validateScannerUrl(
                    `https://${request.url}`,
                    approvedHosts
                );
                const destination = await resolveProxyDestination(
                    destinationUrl,
                    resolver,
                    approvedHosts
                );
                if (clientDisconnected || clientSocket.destroyed || request.aborted) {
                    return;
                }
                const port = 443;
                upstreamSocket = connect(destination.pinnedAddress, port);
                activeTunnelSockets.add(upstreamSocket);
                upstreamSocket.once("close", () => activeTunnelSockets.delete(upstreamSocket));
                upstreamSocket.on("error", (error) => {
                    if (!["ECONNRESET", "EPIPE", "ETIMEDOUT"].includes(error.code)) {
                        console.warn("Scanner proxy tunnel upstream failed:", error.code || "SOCKET_ERROR");
                    }
                    if (!clientSocket.destroyed) {
                        if (tunnelEstablished) {
                            clientSocket.destroy();
                        } else {
                            clientSocket.end(
                                "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n"
                            );
                        }
                    }
                });
                upstreamSocket.setTimeout(PROXY_TIMEOUT_MS, () => {
                    const timeoutError = Object.assign(
                        new Error("The proxy tunnel timed out."),
                        { code: "ETIMEDOUT" }
                    );
                    upstreamSocket.destroy(timeoutError);
                });
                upstreamSocket.once("connect", () => {
                    if (!isPublicIp(upstreamSocket.remoteAddress)
                        || !areSameIpAddress(
                            upstreamSocket.remoteAddress,
                            destination.pinnedAddress.address
                        )) {
                        upstreamSocket.destroy();
                        clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
                        return;
                    }

                    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
                    tunnelEstablished = true;
                    if (head.length > 0) {
                        upstreamSocket.write(head);
                    }
                    clientSocket.pipe(upstreamSocket);
                    upstreamSocket.pipe(clientSocket);
                });
            } catch (error) {
                if (upstreamSocket) {
                    upstreamSocket.destroy();
                }
                const failure = getErrorResponse(error);
                if (!clientSocket.destroyed) {
                    clientSocket.end(
                        `HTTP/1.1 ${failure.status} ${http.STATUS_CODES[failure.status] || "Error"}\r\n`
                        + "Connection: close\r\n"
                        + "Content-Type: application/json\r\n\r\n"
                        + JSON.stringify({ code: failure.code, message: failure.message })
                    );
                }
            }
        };
        handleConnect().catch((error) => {
            console.error("Scanner proxy tunnel failed:", error);
            if (!clientSocket.destroyed) {
                clientSocket.destroy();
            }
        });
    });

    server.on("upgrade", (_request, socket) => {
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    });
    server.on("clientError", (_error, socket) => {
        if (socket.writable && !socket.destroyed) {
            socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        }
    });

    await new Promise((resolve, reject) => {
        const onError = (error) => {
            server.removeListener("listening", onListening);
            reject(error);
        };
        const onListening = () => {
            server.removeListener("error", onError);
            resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(0, "127.0.0.1");
    });

    const address = server.address();
    if (!address || address.address !== "127.0.0.1" || !address.port) {
        await new Promise((resolve) => server.close(resolve));
        throw new Error("The scanner proxy did not bind to an ephemeral loopback port.");
    }

    let closePromise;
    return {
        url: `http://127.0.0.1:${address.port}`,
        isReady: () => {
            const listeningAddress = server.address();
            return server.listening
                && listeningAddress?.address === "127.0.0.1"
                && listeningAddress.port === address.port
                && approvedHosts.size > 0;
        },
        close: () => {
            if (!closePromise) {
                closePromise = new Promise((resolve, reject) => {
                    server.close((error) => error ? reject(error) : resolve());
                    for (const socket of activeSockets) {
                        socket.destroy();
                    }
                    for (const socket of activeTunnelSockets) {
                        socket.destroy();
                    }
                    server.closeAllConnections();
                });
            }
            return closePromise;
        }
    };
}
