import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import express from "express";
import { createRateLimiters } from "../rateLimits.js";

test("server route registrations match rate limiter middleware shapes", async () => {
    const rateLimits = createRateLimiters({});
    const source = await readFile(new URL("../server.js", import.meta.url), "utf8");

    const spreadUsages = [...source.matchAll(/\.\.\.rateLimits\.([a-zA-Z0-9_]+)/g)]
        .map((match) => match[1]);
    for (const name of spreadUsages) {
        assert.ok(
            Array.isArray(rateLimits[name]),
            `rateLimits.${name} is spread in server.js but is not an array`
        );
    }

    const runLimiterUsages = [...source.matchAll(/runLimiters\(\s*rateLimits\.([a-zA-Z0-9_]+)/g)]
        .map((match) => match[1]);
    for (const name of runLimiterUsages) {
        assert.ok(
            Array.isArray(rateLimits[name]) || typeof rateLimits[name] === "function",
            `rateLimits.${name} is passed to runLimiters in server.js but is neither an array nor a middleware function`
        );
    }

    const directUsages = [...source.matchAll(/(?<!\.\.\.|\/|runLimiters\()rateLimits\.([a-zA-Z0-9_]+)/g)]
        .map((match) => match[1]);
    for (const name of directUsages) {
        assert.equal(
            typeof rateLimits[name],
            "function",
            `rateLimits.${name} is passed directly in server.js but is not a middleware function`
        );
    }

    const app = express();
    app.post("/auth/guest", rateLimits.csrf, (_req, res) => res.status(200).end());
    app.post("/logout", (_req, res) => res.status(204).end());
    assert.ok(app._router.stack.some((layer) => layer.route?.path === "/auth/guest"));
    assert.ok(app._router.stack.some((layer) => layer.route?.path === "/logout"));
});
