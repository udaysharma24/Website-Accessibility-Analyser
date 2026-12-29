const SSL_CONNECTION_PARAMETERS = new Set([
    "ssl",
    "sslcert",
    "sslkey",
    "sslmode",
    "sslnegotiation",
    "sslpassword",
    "sslrootcert"
]);

function removeSslConnectionParameters(connectionString) {
    let url;
    try {
        url = new URL(connectionString);
    } catch {
        throw new Error("DB_URL must be a valid PostgreSQL URL in production.");
    }

    if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
        throw new Error("DB_URL must use the PostgreSQL protocol in production.");
    }

    for (const name of [...url.searchParams.keys()]) {
        if (SSL_CONNECTION_PARAMETERS.has(name.toLowerCase())) {
            url.searchParams.delete(name);
        }
    }

    return url.toString();
}

export function createDatabaseConfig(connectionString, isProduction) {
    if (typeof connectionString !== "string" || !connectionString.trim()) {
        throw new Error("DB_URL must be configured before the server can start.");
    }

    return isProduction
        ? {
            connectionString: removeSslConnectionParameters(connectionString),
            ssl: { rejectUnauthorized: true }
        }
        : {
            connectionString,
            ssl: false
        };
}
