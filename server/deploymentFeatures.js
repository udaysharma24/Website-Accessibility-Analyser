import { createScannerLaunchOptions, ScannerConfigurationError } from "./urlSecurity.js";

const FEATURE_FAILURES = Object.freeze({
    emailAuthEnabled: {
        code: "EMAIL_AUTH_UNAVAILABLE",
        message: "Email registration and verification are temporarily unavailable. Google sign-in is still available."
    },
    newScansEnabled: {
        code: "SCANNING_UNAVAILABLE",
        message: "New accessibility scans are temporarily unavailable while secure scanning infrastructure is configured."
    }
});

export function isEmailAuthEnabled(env = process.env) {
    const configuredValue = env.EMAIL_AUTH_ENABLED;
    if (typeof configuredValue !== "string" || configuredValue.trim() === "") {
        return env.NODE_ENV !== "production";
    }
    return configuredValue.trim().toLowerCase() === "true";
}

function isScannerEnabled(env) {
    try {
        createScannerLaunchOptions(env);
        return true;
    } catch (error) {
        if (error instanceof ScannerConfigurationError) {
            return false;
        }
        throw error;
    }
}

export function getDeploymentFeatures(env = process.env) {
    return Object.freeze({
        emailAuthEnabled: isEmailAuthEnabled(env),
        newScansEnabled: isScannerEnabled(env)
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
        if (features[feature] === true) {
            return next();
        }
        return sendFeatureUnavailable(res, feature);
    };
}
