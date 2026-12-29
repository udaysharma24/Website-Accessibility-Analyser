import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import cors from "cors";
import express from "express";
import {
    createFeatureGate,
    getDeploymentFeatures
} from "../deploymentFeatures.js";
import { createCorsConfig } from "../corsConfig.js";
import getAuditReportPath from "../reportPath.js";

async function requestPreflight(origin, env = {
    NODE_ENV: "production",
    CLIENT_URL: "https://intelliaccess.vercel.app/"
}) {
    const app = express();
    const { corsOptions } = createCorsConfig(env);

    app.use(cors(corsOptions));
    app.options("*", cors(corsOptions));
    app.use((error, req, res, next) => {
        if (error.status === 403) {
            return res.status(403).json({ code: "CORS_ORIGIN_REJECTED" });
        }
        return next(error);
    });

    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();

    try {
        return await fetch(`http://127.0.0.1:${address.port}/url_input`, {
            method: "OPTIONS",
            headers: {
                Origin: origin,
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "content-type"
            }
        });
    } finally {
        server.close();
        await once(server, "close");
    }
}

test("production preflight allows the configured credentialed client origin", async () => {
    const response = await requestPreflight("https://intelliaccess.vercel.app");

    assert.equal(response.status, 204);
    assert.equal(
        response.headers.get("access-control-allow-origin"),
        "https://intelliaccess.vercel.app"
    );
    assert.equal(response.headers.get("access-control-allow-credentials"), "true");
    assert.match(response.headers.get("access-control-allow-methods"), /POST/);
    assert.match(response.headers.get("access-control-allow-headers"), /content-type/i);
});

test("preflight rejects origins outside the production allowlist", async () => {
    const response = await requestPreflight("https://untrusted.example");

    assert.equal(response.status, 403);
    assert.equal(response.headers.get("access-control-allow-origin"), null);
});

test("development preflight allows localhost without weakening production origins", async () => {
    const response = await requestPreflight("http://localhost:3000", {
        NODE_ENV: "development",
        CLIENT_URL: "http://localhost:3000"
    });

    assert.equal(response.status, 204);
    assert.equal(response.headers.get("access-control-allow-origin"), "http://localhost:3000");
    assert.equal(response.headers.get("access-control-allow-credentials"), "true");
});

test("verification client URL uses configured origin and defaults to localhost in development", () => {
    assert.equal(
        createCorsConfig({
            NODE_ENV: "production",
            CLIENT_URL: "https://client.example/path"
        }).clientUrl,
        "https://client.example"
    );
    assert.equal(
        createCorsConfig({ NODE_ENV: "development" }).clientUrl,
        "http://localhost:3000"
    );
    assert.throws(
        () => createCorsConfig({ NODE_ENV: "production" }),
        /CLIENT_URL or FRONTEND_URL must be configured/
    );
});

test("report paths are unique per numeric audit ID and reject path input", () => {
    assert.notEqual(getAuditReportPath(11), getAuditReportPath(12));
    assert.throws(() => getAuditReportPath("../other"), /valid audit ID/i);
});

test("production feature availability defaults email auth and scanning to disabled", () => {
    assert.deepEqual(
        getDeploymentFeatures({ NODE_ENV: "development" }),
        { emailAuthEnabled: true, newScansEnabled: true }
    );
    assert.deepEqual(
        getDeploymentFeatures({ NODE_ENV: "production" }),
        { emailAuthEnabled: false, newScansEnabled: false }
    );
    assert.deepEqual(
        getDeploymentFeatures({
            NODE_ENV: "production",
            EMAIL_AUTH_ENABLED: "true",
            SCANNER_EGRESS_PROXY_URL: "https://controlled-egress.example"
        }),
        { emailAuthEnabled: true, newScansEnabled: true }
    );
    assert.equal(
        getDeploymentFeatures({
            NODE_ENV: "production",
            EMAIL_AUTH_ENABLED: "false",
            SCANNER_EGRESS_PROXY_URL: "not-a-proxy"
        }).newScansEnabled,
        false
    );
});

async function postThroughFeatureGate(feature, effects) {
    const app = express();
    app.post(
        "/",
        createFeatureGate(feature, { [feature]: false }),
        (req, res) => {
            effects.databaseInsert += 1;
            effects.tokenMutation += 1;
            effects.smtpSend += 1;
            effects.scan += 1;
            res.status(200).end();
        }
    );
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    try {
        return await fetch(`http://127.0.0.1:${address.port}/`, { method: "POST" });
    } finally {
        server.close();
        await once(server, "close");
    }
}

test("disabled email registration and resend are rejected before database, token, or SMTP work", async () => {
    for (const route of ["register", "resend"]) {
        const effects = {
            databaseInsert: 0,
            tokenMutation: 0,
            smtpSend: 0,
            scan: 0
        };
        const response = await postThroughFeatureGate("emailAuthEnabled", effects);
        const body = await response.json();

        assert.equal(response.status, 503, `${route} should be unavailable`);
        assert.equal(body.code, "EMAIL_AUTH_UNAVAILABLE");
        assert.match(body.message, /Google sign-in is still available/);
        assert.deepEqual(effects, {
            databaseInsert: 0,
            tokenMutation: 0,
            smtpSend: 0,
            scan: 0
        });
    }
});

test("disabled scanner gate rejects new scan work before the handler runs", async () => {
    const effects = { databaseInsert: 0, tokenMutation: 0, smtpSend: 0, scan: 0 };
    const response = await postThroughFeatureGate("newScansEnabled", effects);
    const body = await response.json();

    assert.equal(response.status, 503);
    assert.equal(body.code, "SCANNING_UNAVAILABLE");
    assert.deepEqual(effects, {
        databaseInsert: 0,
        tokenMutation: 0,
        smtpSend: 0,
        scan: 0
    });
});
