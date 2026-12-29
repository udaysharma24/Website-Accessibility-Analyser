import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "pg";
import { createDatabaseConfig } from "../databaseConfig.js";

const neonUrl =
    "postgresql://test-user:test-password@ep-example.neon.tech/intelliaccess?sslmode=no-verify&sslrootcert=%2Ftmp%2Fca.pem&sslnegotiation=direct&channel_binding=require";

test("production PostgreSQL configuration strips URL TLS overrides and verifies certificates", () => {
    const config = createDatabaseConfig(neonUrl, true);
    const client = new Client(config);
    const parsedUrl = new URL(config.connectionString);

    assert.equal(client.connectionParameters.ssl.rejectUnauthorized, true);
    assert.notEqual(client.connectionParameters.sslnegotiation, "direct");
    assert.equal(parsedUrl.searchParams.get("channel_binding"), "require");
    for (const name of [
        "ssl",
        "sslcert",
        "sslkey",
        "sslmode",
        "sslnegotiation",
        "sslpassword",
        "sslrootcert"
    ]) {
        assert.equal(parsedUrl.searchParams.has(name), false);
    }
});

test("development PostgreSQL configuration preserves the existing local SSL behavior", () => {
    const config = createDatabaseConfig(neonUrl, false);

    assert.equal(config.connectionString, neonUrl);
    assert.equal(config.ssl, false);
});

test("production PostgreSQL configuration rejects non-PostgreSQL connection strings", () => {
    assert.throws(
        () => createDatabaseConfig("https://db.example.invalid", true),
        /PostgreSQL protocol/
    );
});
