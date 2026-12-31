import { isProductionEmailTransportReady } from "./verificationEmail.js";

const FEATURE_FAILURES = Object.freeze({
    emailAuthEnabled: {
        code: "EMAIL_AUTH_UNAVAILABLE",
        message: "Email registration and verification are temporarily unavailable. Google sign-in is still available."
    },
    newScansEnabled: {
        code: "SCANNING_UNAVAILABLE",
        message: "Accessibility scanning is temporarily unavailable due to a service issue on IntelliAccess's side. Previously saved, authorized reports remain available."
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

export function getDeploymentFeatures(
    env = process.env,
    { scannerReady = false, scannerStatus = null } = {}
) {
    const scannerRequested = typeof env.SCANNER_ENABLED === "string"
        && env.SCANNER_ENABLED.trim().toLowerCase() === "true";
    const resolvedScannerStatus = scannerStatus || (
        !scannerRequested
            ? "disabled"
            : scannerReady === true
                ? "ready"
                : "unavailable"
    );
    return Object.freeze({
        emailAuthEnabled: isEmailAuthEnabled(env),
        newScansEnabled: scannerRequested
            && scannerReady === true
            && resolvedScannerStatus === "ready",
        scannerStatus: resolvedScannerStatus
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
