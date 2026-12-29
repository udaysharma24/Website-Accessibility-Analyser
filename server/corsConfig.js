function normalizeOrigin(value) {
    try {
        return new URL(value).origin;
    } catch {
        throw new Error("CLIENT_URL and FRONTEND_URL must be valid absolute URLs.");
    }
}

export function createCorsConfig(env = process.env) {
    const isProduction = env.NODE_ENV === "production";
    const configuredClientUrls = [env.CLIENT_URL, env.FRONTEND_URL].filter(Boolean);
    if (isProduction && configuredClientUrls.length === 0) {
        throw new Error("CLIENT_URL or FRONTEND_URL must be configured in production.");
    }
    const clientUrl = configuredClientUrls.length
        ? normalizeOrigin(configuredClientUrls[0])
        : "http://localhost:3000";
    const allowedOrigins = new Set([
        ...configuredClientUrls.map(normalizeOrigin),
        ...(!isProduction ? ["http://localhost:3000", "http://127.0.0.1:3000"] : [])
    ]);

    return {
        clientUrl,
        corsOptions: {
            origin(origin, callback) {
                if (!origin || allowedOrigins.has(origin)) {
                    return callback(null, true);
                }
                const error = new Error("Origin is not allowed by CORS.");
                error.status = 403;
                return callback(error);
            },
            credentials: true,
            methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
            allowedHeaders: ["Content-Type", "Authorization", "X-CSRF-Token"]
        },
        allowedOrigins
    };
}
