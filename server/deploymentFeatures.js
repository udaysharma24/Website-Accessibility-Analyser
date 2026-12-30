import { isProductionEmailTransportReady } from "./verificationEmail.js";

const FEATURE_FAILURES = Object.freeze({
    emailAuthEnabled: {
        code: "EMAIL_AUTH_UNAVAILABLE",
        message: "Email registration and verification are temporarily unavailable. Google sign-in is still available."
    },
    newScansEnabled: {
        code: "SCANNING_UNAVAILABLE",
        message: "New accessibility scans are disabled or scanner security checks are not ready. Only administrator-approved website domains can be scanned."
    }
});

export function isEmailAuthEnabled(env = process.env) {
    const configuredValue = env.EMAIL_AUTH_ENABLED;
    const requested = typeof configuredValue !== "string" || configuredValue.trim() === ""
        ? env.NODE_ENV !== "production"
        : configuredValue.trim().toLowerCase() === "true";
    if (!requested) {
        return false;
    }
    if (env.NODE_ENV === "production" && !isProductionEmailTransportReady(env)) {
        return false;
    }
    return true;
}

export function getDeploymentFeatures(env = process.env, { scannerReady = false } = {}) {
    return Object.freeze({
        emailAuthEnabled: isEmailAuthEnabled(env),
        newScansEnabled: typeof env.SCANNER_ENABLED === "string"
            && env.SCANNER_ENABLED.trim().toLowerCase() === "true"
            && scannerReady === true
    });
}

export function sendFeatureUnavailable(res, feature) {
    const failure = FEATURE_FAILURES[feature];
    if (!failure) {
        throw new TypeError(`Unknown deployment feature: ${feature}`);
    }
    return res.set("Cache-Control", "no-store")
        .status(503)
        .json(failure);
}

export function createFeatureGate(feature, features) {
    return (req, res, next) => {
        const currentFeatures = typeof features === "function" ? features() : features;
        if (currentFeatures[feature] === true) {
            return next();
        }
        return sendFeatureUnavailable(res, feature);
    };
}
