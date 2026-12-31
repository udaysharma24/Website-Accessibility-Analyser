import dotenv from "dotenv"
import express from "express"
import cors from "cors"
import { fileURLToPath } from "url"
import path from "path"
import { dirname } from "path"
import bcrypt from "bcrypt"
import pool from "./db.js"
import session from "express-session"
import { UAParser } from "ua-parser-js"
import accessibilityTest, {
    BrowserInitializationError,
    isBrowserInitializationFailure,
    probeBrowserLaunch
} from "./accessibilityTest.js"
import passport from "passport"
import getaccess_fixes, { getRecommendationCacheModel } from "./AI_accessibilityFixes.js"
import nodemailer from "nodemailer"
import crypto from "crypto"
import helmet from "helmet";
import connect_pg from "connect-pg-simple"
import cookieParser from "cookie-parser"
import { createCorsConfig } from "./corsConfig.js"
import {
    consumeOAuthState,
    hashVerificationToken,
    issueOAuthState,
    normalizeEmail,
    verifyPasswordHash
} from "./authUtils.js"
import {
    AccountServiceError,
    authenticateVerificationResend,
    consumeNativeVerificationToken,
    deliverThenRotateNativeVerificationToken,
    linkGoogleAccount,
    registerNativeAccount,
    resolveExistingAccountForRegistration,
    resolveGoogleAccount
} from "./accountService.js"
import { authorizeAudit, getAuditOwnerId, getSessionIdentity } from "./auditAuthorization.js"
import { authorizeSuperAdmin } from "./adminAuthorization.js"
import {
    destroySession,
    establishLoginSession,
    getSessionCookieClearOptions,
    getSessionCookieOptions,
    transitionToGuestSession
} from "./sessionAuth.js"
import {
    createDomainRequest,
    DomainAuthorizationError,
    getAuthenticatedCustomer,
    getScanPolicy,
    listAdminDomainRequests,
    listCustomerDomainRequests,
    reviewDomainRequest
} from "./domainAuthorization.js"
import {
    AuditReportConflictError,
    AuditReportTooLargeError,
    loadAuditReport,
    storeAuditReport,
    toAnalyticsReport
} from "./auditReports.js"
import {
    fetchPublicUrl,
    normalizeHttpUrl,
    parseApprovedHosts,
    ScannerConfigurationError,
    UrlSecurityError
} from "./urlSecurity.js"
import { startScannerProxy } from "./scannerProxy.js"
import {
    buildCloudflareGuardrails,
    CloudflareBrowserError,
    getCloudflareBrowserConfig,
    resolveScannerProvider
} from "./cloudflareBrowser.js"
import {
    getPinnedFetchLimits,
    shouldEnableCloudflarePinnedFetch
} from "./cdpPinnedFetch.js"
import { createCsrfProtection, createCsrfToken } from "./csrfProtection.js"
import {
    createRateLimiters,
    getRateLimitActorKey,
    runLimiters
} from "./rateLimits.js"
import { getCachedRecommendations } from "./recommendationCache.js"
import { methodNotAllowed } from "./httpMethodGuard.js"
import {
    createFeatureGate,
    getDeploymentFeatures,
    sendFeatureUnavailable
} from "./deploymentFeatures.js"
import {
    logVerificationOperationFailure,
    sendVerificationEmail,
    VerificationEmailDeliveryError
} from "./verificationEmail.js"

const PgSession= connect_pg(session)
const VERIFICATION_TOKEN_TTL_MS = 24 * 60 * 60 * 1000
const REGISTRATION_RESPONSE_MESSAGE =
    "If the account can be registered, a verification email will be sent."
const VERIFICATION_RESEND_RESPONSE_MESSAGE =
    "If the supplied credentials belong to an unverified account, a verification email will be sent."

const _filename= fileURLToPath(import.meta.url)
const __dirname= dirname(_filename)
dotenv.config({ path: path.join(__dirname, ".env") });

const app= express()
const port= process.env.PORT || 3001
let scanInProgress = false
let activeScanOwner = null
let activeScanAuditId = null
const inFlightUrlSubmissions = new Set()

function formatUrlSecurityPayload(error) {
    return {
        code: error.code,
        message: error.message,
        ...(error.details && typeof error.details === "object" ? error.details : {})
    };
}

function saveSession(req) {
    return new Promise((resolve, reject) => {
        req.session.save((error) => error ? reject(error) : resolve());
    });
}

function sessionAuthFailure(req, res) {
    const identity = getSessionIdentity(req);
    if (identity.kind === "invalid") {
        res.status(401).json({
            code: "AUTHENTICATION_REQUIRED",
            message: "Your session is no longer valid. Sign in again."
        });
        return null;
    }
    return identity;
}

async function startserver() {
    const isProduction = process.env.NODE_ENV === "production";
    if (!process.env.SESSION_SECRET) {
        throw new Error("SESSION_SECRET must be configured before the server can start.");
    }

    const { clientUrl, corsOptions, allowedOrigins } = createCorsConfig(process.env);
    const rateLimits = createRateLimiters(process.env);
    let scannerProxy = null;
    let demoHosts = new Set();
    const scannerRequested = process.env.SCANNER_ENABLED?.trim().toLowerCase() === "true";
    let scannerProvider = "local";
    let cloudflareConfig = null;
    const pinnedFetchEnabled = shouldEnableCloudflarePinnedFetch(process.env);
    const pinnedFetchLimits = getPinnedFetchLimits(process.env);
    const startupProbeRequested = process.env.SCANNER_STARTUP_PROBE?.trim().toLowerCase() === "false"
        ? false
        : isProduction;
    let scannerBrowserReady = false;
    let scannerUnavailableUntil = 0;
    const SCANNER_RECOVERY_COOLDOWN_MS = 5 * 60 * 1000;
    if (scannerRequested) {
        try {
            scannerProvider = resolveScannerProvider(process.env);
            demoHosts = parseApprovedHosts(process.env.SCANNER_APPROVED_HOSTS);
            if (scannerProvider === "cloudflare") {
                cloudflareConfig = getCloudflareBrowserConfig(process.env);
                buildCloudflareGuardrails(demoHosts);
                if (cloudflareConfig.allowCustomerDomains && !pinnedFetchEnabled) {
                    scannerBrowserReady = false;
                    console.error(
                        "[IntelliAccess] Refusing to enable Cloudflare customer-domain scanning without Render-pinned CDP fetch fulfillment (CLOUDFLARE_PINNED_FETCH=true)."
                    );
                } else {
                    scannerBrowserReady = true;
                    console.info(
                        `Cloudflare Browser Run Direct CDP adapter ready (pinnedFetch=${pinnedFetchEnabled}, customer-domain scanning ${cloudflareConfig.allowCustomerDomains ? "enabled" : "restricted to demo hosts"}).`
                    );
                }
            } else {
                scannerBrowserReady = !startupProbeRequested;
                scannerProxy = await startScannerProxy({ approvedHosts: demoHosts });
                console.info("The loopback scanner proxy is ready with administrator-approved hosts.");
                if (startupProbeRequested) {
                    const probe = await probeBrowserLaunch({ proxyUrl: scannerProxy.url });
                    scannerBrowserReady = probe.ready === true;
                    if (scannerBrowserReady) {
                        console.info("Sandboxed Chromium startup readiness check passed.");
                    } else {
                        scannerUnavailableUntil = Number.POSITIVE_INFINITY;
                    }
                }
            }
        } catch (error) {
            scannerBrowserReady = false;
            console.error("Scanner startup failed; production scanning remains disabled:", error);
        }
    }
    const resolveScannerStatus = () => {
        if (!scannerRequested) {
            return "disabled";
        }
        if (scannerProvider === "local" && scannerProxy?.isReady() !== true) {
            return "unavailable";
        }
        if (scannerProvider === "cloudflare" && !cloudflareConfig) {
            return "unavailable";
        }
        if (!scannerBrowserReady) {
            return "unavailable";
        }
        if (scannerUnavailableUntil > Date.now()) {
            return "unavailable";
        }
        return "ready";
    };
    const isCustomerDomainScanAllowed = (scanPolicy) => {
        if (scanPolicy?.authorizationType === "environment_demo") {
            return true;
        }
        if (scannerProvider === "cloudflare") {
            return cloudflareConfig?.allowCustomerDomains === true && pinnedFetchEnabled === true;
        }
        return true;
    };
    const getCurrentDeploymentFeatures = () => {
        const scannerStatus = resolveScannerStatus();
        return getDeploymentFeatures(process.env, {
            scannerReady: scannerStatus === "ready",
            scannerStatus
        });
    };
    const deploymentFeatures = getCurrentDeploymentFeatures();
    const emailAuthGate = createFeatureGate("emailAuthEnabled", deploymentFeatures);
    const newScansGate = createFeatureGate("newScansEnabled", getCurrentDeploymentFeatures);
    const dummyPasswordHash = await bcrypt.hash(crypto.randomBytes(32).toString("hex"), 10);

    app.use(cors(corsOptions));
    app.options("*", cors(corsOptions));
    app.set("trust proxy", isProduction ? 1 : false)
    app.use(cookieParser())
    app.use(express.json({ limit: "64kb" }))
    app.use(express.urlencoded({ extended: false, limit: "16kb", parameterLimit: 100 }))
    const sessionCookieOptions = getSessionCookieOptions(isProduction, process.env);
    app.use(session({
        store: new PgSession({
            pool: pool,
            tableName: "session",
            createTableIfMissing: true,
        }),
        secret: process.env.SESSION_SECRET,
        resave: false,
        saveUninitialized: false,
        cookie: sessionCookieOptions,
    }));
    await import("./passportConfig.js");
    app.use(passport.initialize())
    app.use(passport.session())
    app.use(helmet())
    app.use(createCsrfProtection({
        allowedOrigins,
        sessionSecret: process.env.SESSION_SECRET
    }));
    const asyncRoute = (handler) => (req, res, next) =>
        Promise.resolve().then(() => handler(req, res, next)).catch(next);
    const noStore = (_req, res, next) => {
        res.set("Cache-Control", "no-store");
        return next();
    };
    const superAdminOnly = asyncRoute(async(req, res, next) => {
        const access = await authorizeSuperAdmin(pool, req);
        if (!access.allowed) {
            return res.status(access.status).json({
                code: access.code,
                message: access.message
            });
        }
        req.superAdminUserId = access.userId;
        return next();
    });

    app.get("/csrf-token", rateLimits.csrf, asyncRoute(async(req, res) => {
        req.session.csrfReady = true;
        await saveSession(req);
        res.set("Cache-Control", "no-store");
        return res.status(200).json({
            csrfToken: createCsrfToken(req.sessionID, process.env.SESSION_SECRET)
        });
    }));

    app.get("/health", async (req, res) => {
        const scannerStatus = resolveScannerStatus();
        const scannerInfo = {
            status: scannerStatus,
            provider: scannerProvider,
            pinnedFetchEnabled: scannerProvider === "cloudflare" ? pinnedFetchEnabled : false,
            customerDomainsEnabled: scannerProvider === "cloudflare"
                ? (cloudflareConfig?.allowCustomerDomains === true && pinnedFetchEnabled === true)
                : scannerStatus === "ready"
        };
        try {
            await pool.query("SELECT 1");
            return res.status(200).json({
                status: "ok",
                database: "ok",
                scanner: scannerInfo
            });
        } catch (error) {
            console.error("Health check database query failed:", error);
            return res.status(503).json({
                status: "unavailable",
                dependency: "database",
                scanner: scannerInfo
            });
        }
    });
    app.get("/features", (req, res) => {
        res.set("Cache-Control", "no-store");
        const features = getCurrentDeploymentFeatures();
        return res.status(200).json({
            ...features,
            scannerProvider,
            pinnedFetchEnabled: scannerProvider === "cloudflare" ? pinnedFetchEnabled : false,
            customerDomainsEnabled: scannerProvider === "cloudflare"
                ? (cloudflareConfig?.allowCustomerDomains === true && pinnedFetchEnabled === true)
                : features.newScansEnabled,
            demoHosts: features.newScansEnabled ? [...demoHosts].sort() : []
        });
    });
    app.post("/register", ...rateLimits.registration, emailAuthGate, asyncRoute(async(req, res)=>{
        const username= req.body.username
        const email = normalizeEmail(req.body?.email)
        const password= req.body.password
        if (!email || typeof password !== "string" || !password) {
            return res.status(400).json({ message: "Please don't leave the fields empty!" });
        }

        const token = crypto.randomBytes(32).toString("hex");
        const hashedpassword= await bcrypt.hash(password, 10)
        try
        {
            await registerNativeAccount(pool, {
                username,
                email,
                passwordHash: hashedpassword,
                verificationTokenHash: hashVerificationToken(token),
                verificationTokenExpiresAt: new Date(Date.now() + VERIFICATION_TOKEN_TTL_MS)
            });
        }
        catch(err)
        {
            if (err instanceof AccountServiceError) {
                if (err.code === "ACCOUNT_EXISTS") {
                    const existingState = await resolveExistingAccountForRegistration(pool, {
                        email,
                        password,
                        dummyPasswordHash,
                        compare: bcrypt.compare.bind(bcrypt)
                    });
                    if (existingState === "verified_account_exists") {
                        console.info(
                            "[IntelliAccess] Registration matched a verified account with confirmed credentials; no verification email sent."
                        );
                        return res.set("Cache-Control", "no-store")
                            .status(409)
                            .json({
                                code: "ACCOUNT_ALREADY_EXISTS",
                                message: "An account already exists with this email address. Please sign in to your existing IntelliAccess account."
                            });
                    }
                    if (existingState === "unverified_account_exists") {
                        console.info(
                            "[IntelliAccess] Registration matched an unverified account with confirmed credentials; no verification email sent."
                        );
                        return res.set("Cache-Control", "no-store")
                            .status(409)
                            .json({
                                code: "ACCOUNT_PENDING_VERIFICATION",
                                message: "An account with this email address is awaiting verification. Check your inbox or request a new verification link."
                            });
                    }
                    console.info(
                        "[IntelliAccess] Registration request matched an existing account; no verification email sent."
                    );
                    return res.set("Cache-Control", "no-store")
                        .status(202)
                        .json({ message: REGISTRATION_RESPONSE_MESSAGE });
                }
                return res.status(err.status).json({ message: err.message });
            }
            logVerificationOperationFailure("registration", "registration-database", err);
            return res.status(500).json({ error: "Database error" })
        }
        try {
            await sendVerificationEmail(nodemailer, process.env, {
                flow: "registration",
                to: email,
                username,
                clientUrl,
                token
            });
            return res.set("Cache-Control", "no-store")
                .status(202)
                .json({ message: REGISTRATION_RESPONSE_MESSAGE });
        } catch (error) {
            if (!(error instanceof VerificationEmailDeliveryError)) {
                throw error;
            }
            return res.set("Cache-Control", "no-store")
                .status(503)
                .json({
                    code: "VERIFICATION_EMAIL_DELIVERY_FAILED",
                    message: "We couldn't send a verification email right now. Please try again later."
                });
        }
    }))
    app.get("/env-test", (req, res) => {
        res.json({ status: "ok" });
    });
    app.get("/verify/:token", (req, res) => {
        return res.redirect(302,
            `${clientUrl}/verify?token=${encodeURIComponent(req.params.token)}`);
    });
    app.post("/verify", ...rateLimits.verificationToken, asyncRoute(async(req, res) => {
        const token = req.body?.token;
        if (typeof token !== "string" || !/^[a-f\d]{64}$/i.test(token)) {
            return res.status(400).json({
                code: "VERIFICATION_TOKEN_INVALID",
                message: "This verification link is invalid or expired."
            });
        }
        const verified = await consumeNativeVerificationToken(pool, token);
        if (!verified) {
            return res.status(410).json({
                code: "VERIFICATION_TOKEN_EXPIRED",
                message: "This verification link is invalid or expired. Request a new link."
            });
        }
        return res.status(200).json({
            message: "Email verified. You can now sign in."
        });
    }));
    app.post("/login", ...rateLimits.login, asyncRoute(async(req, res)=>{
        const email = normalizeEmail(req.body?.email)
        const password = req.body?.password
        if(!email || typeof password !== "string" || !password)
            return res.status(400).json({message: "Please don't leave the fields empty!"})
        const result = await pool.query(
            "SELECT id, username, email, password, verified FROM users WHERE lower(btrim(email))=$1 ORDER BY id LIMIT 2",
            [email]
        );
        const user = result.rows.length === 1 ? result.rows[0] : null;
        const passwordMatches = await verifyPasswordHash(
            password,
            user?.password || dummyPasswordHash,
            bcrypt.compare.bind(bcrypt)
        );
        if (!user || !user.verified || !passwordMatches) {
            return res.status(401).json({
                code: "INVALID_CREDENTIALS",
                message: "Email or password is incorrect, or the account is not verified."
            });
        }
        await establishLoginSession(req, user, "password");
        return res.status(200).json({
            message: "Login successful.",
            user: { id: user.id, username: user.username }
        });
    }));
    app.post("/verification/resend", ...rateLimits.verification, emailAuthGate, asyncRoute(async(req, res) => {
        let user;
        try {
            user = await authenticateVerificationResend(pool, {
                email: req.body?.email,
                password: req.body?.password,
                dummyPasswordHash,
                compare: bcrypt.compare.bind(bcrypt)
            });
        } catch (error) {
            logVerificationOperationFailure("resend", "resend-eligibility", error);
            return res.set("Cache-Control", "no-store")
                .status(503)
                .json({
                    code: "VERIFICATION_REQUEST_FAILED",
                    message: "The verification request could not be completed. Please try again later."
                });
        }
        if (user) {
            const token = crypto.randomBytes(32).toString("hex");
            let tokenRotated;
            try {
                tokenRotated = await deliverThenRotateNativeVerificationToken(
                    pool,
                    user.id,
                    token,
                    new Date(Date.now() + VERIFICATION_TOKEN_TTL_MS),
                    () => sendVerificationEmail(nodemailer, process.env, {
                        flow: "resend",
                        to: user.email,
                        username: user.username,
                        clientUrl,
                        token
                    })
                );
            } catch (error) {
                if (error instanceof VerificationEmailDeliveryError) {
                    return res.set("Cache-Control", "no-store")
                        .status(503)
                        .json({
                            code: "VERIFICATION_EMAIL_DELIVERY_FAILED",
                            message: "We couldn't send a verification email right now. Please try again later."
                        });
                }
                logVerificationOperationFailure("resend", "resend-token-rotation", error);
                return res.set("Cache-Control", "no-store")
                    .status(503)
                    .json({
                        code: "VERIFICATION_REQUEST_FAILED",
                        message: "The verification request could not be completed. Please try again later."
                    });
            }
            if (!tokenRotated) {
                console.info(
                    "[IntelliAccess] Verification resend completed without token rotation; the account is no longer pending."
                );
            }
        } else {
            console.info(
                "[IntelliAccess] Verification resend skipped; credentials or account status were not eligible."
            );
        }
        return res.set("Cache-Control", "no-store")
            .status(202)
            .json({ message: VERIFICATION_RESEND_RESPONSE_MESSAGE });
    }));
    app.post("/url_input", ...rateLimits.urlAbuse, newScansGate, async(req, res)=>{
        const actorKey = getRateLimitActorKey(req, process.env);
        let submissionLockHeld = false;
        try {
            const identity = sessionAuthFailure(req, res);
            if (!identity) {
                return;
            }
            const inputUrl = req.body?.url;
            if (typeof inputUrl !== "string" || !inputUrl.trim()) {
                return res.status(400).json({
                    code: "URL_REQUIRED",
                    message: "Please enter a website URL.",
                    status_code: 400
                });
            }

            let parsedUrl;
            try {
                parsedUrl = normalizeHttpUrl(inputUrl);
            } catch (error) {
                if (!(error instanceof UrlSecurityError)) {
                    throw error;
                }
                return res.status(error.status).json({
                    ...formatUrlSecurityPayload(error),
                    status_code: error.status
                });
            }

            let scanPolicy;
            try {
                scanPolicy = await getScanPolicy(pool, {
                    targetUrl: parsedUrl.href,
                    userId: identity.kind === "authenticated" ? identity.userId : null,
                    demoHosts
                });
            } catch (error) {
                if (error instanceof DomainAuthorizationError) {
                    return res.status(error.status).json({
                        code: error.code,
                        message: error.message,
                        status_code: error.status
                    });
                }
                if (!(error instanceof UrlSecurityError)) {
                    throw error;
                }
                return res.status(error.status).json({
                    ...formatUrlSecurityPayload(error),
                    status_code: error.status
                });
            }

            if (!isCustomerDomainScanAllowed(scanPolicy)) {
                return res.status(403).json({
                    code: "CUSTOMER_SCANNING_RESTRICTED",
                    message: "Cloudflare-backed production scanning is currently restricted to approved demonstration websites while final security validation is completed.",
                    status_code: 403
                });
            }

            if (inFlightUrlSubmissions.has(actorKey)) {
                return res.status(409).json({
                    code: "DUPLICATE_AUDIT_IN_PROGRESS",
                    message: "Another audit submission from your account is already being checked. Please wait for it to finish."
                });
            }
            inFlightUrlSubmissions.add(actorKey);
            submissionLockHeld = true;

            const url = parsedUrl.toString();
            const start = Date.now();
            let response;
            try {
                response = await fetchPublicUrl(url, {
                    approvedHosts: new Set(scanPolicy.targetHosts),
                    timeoutMs: 15000
                });
            } catch (error) {
                if (error.code === "URL_FETCH_TIMEOUT") {
                    return res.status(504).json({
                        code: "TARGET_TIMEOUT",
                        message: "The target website did not respond within 15 seconds."
                    });
                }
                if (error instanceof UrlSecurityError) {
                    return res.status(error.status).json(formatUrlSecurityPayload(error));
                }
                console.error("Target website request failed:", error);
                return res.status(502).json({
                    code: "TARGET_UNREACHABLE",
                    message: "The target website could not be reached."
                });
            }

            // Charge the resource-consuming audit submission quota only after
            // authentication, CSRF, URL validation, domain grant verification,
            // and redirect authorization have all succeeded.
            const quotaAllowed = await runLimiters(rateLimits.urlSubmission, req, res);
            if (!quotaAllowed) {
                return;
            }

            const end = Date.now();
            const useragent= req.headers['user-agent']
            const parser= new UAParser(useragent)
            const ua= parser.getResult()
            const status_code= response.statusCode
            const user_id= getAuditOwnerId(identity)
            const scan_duration= end-start
            const device_type= ua.device.type || "desktop"
            const browser= ua.browser.name || "Unknown browser"
            const ip_address= req.ip || req.socket.remoteAddress
            const result= await pool.query(
                "INSERT INTO audit_history(url, user_id, status_code, scan_duration, device_type, browser, ip_address, result_summary) VALUES($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *", [url, user_id, status_code, scan_duration, device_type, browser, ip_address, null]
            )
            const audit= result.rows[0]
            console.log(`Audit URL is ${audit.url}`)
            req.session.url= audit.url
            req.session.audit_id= audit.id
            if (identity.kind === "guest") {
                const guestAuditIds = Array.isArray(req.session.guestAuditIds)
                    ? req.session.guestAuditIds.map(String)
                    : [];
                guestAuditIds.push(String(audit.id));
                req.session.guestAuditIds = [...new Set(guestAuditIds)];
            }
            req.session.save((err) => {
                if(err)
                {
                    console.error(err);
                    return res.status(500).json({ message: "Session save failed" });
                }
                res.status(200).json({ message: "Audit created successfully!!", status_code: 200, url: req.session.url, audit_id: req.session.audit_id });
            });
        }
        catch(error) {
            console.error("Failed to create audit history entry:", error);
            res.status(500).json({
                code: "AUDIT_CREATE_FAILED",
                message: "The audit request could not be saved."
            });
        } finally {
            if (submissionLockHeld) {
                inFlightUrlSubmissions.delete(actorKey);
            }
        }
    })
    app.post("/analytics", ...rateLimits.persist, async(req, res)=>{
        const audit_id = req.body?.audit_id;
        try {
            const access = await authorizeAudit(pool, req, audit_id);
            if (!access.allowed) {
                return res.status(access.status).json({
                    code: access.code,
                    message: access.message
                });
            }
            const report = await loadAuditReport(pool, access.audit.id);
            if (!report) {
                return res.status(404).json({
                    code: "AUDIT_REPORT_NOT_FOUND",
                    message: "The accessibility report is unavailable. Run the scan again."
                });
            }

            return res.status(200).json({
                message: `Accessibility results were saved for ${access.audit.url}.`
            });
        } catch (error) {
            console.error("Failed to persist accessibility results:", error);
            return res.status(500).json({
                code: "ANALYTICS_PERSIST_FAILED",
                message: "Accessibility results could not be saved."
            });
        }
    })
    app.post("/logout", noStore, asyncRoute(async(req, res)=>{
        try {
            await destroySession(req);
            res.clearCookie("connect.sid", getSessionCookieClearOptions(isProduction, process.env));
            return res.status(204).end();
        } catch (error) {
            console.error("Error destroying session:", error);
            return res.status(500).json({
                code: "LOGOUT_FAILED",
                message: "Sign-out could not be completed. Please try again."
            });
        }
    }))
    app.post("/auth/guest", noStore, rateLimits.csrf, asyncRoute(async(req, res) => {
        try {
            const result = await transitionToGuestSession(req);
            return res.status(200).json({
                authenticated: false,
                authMethod: "guest",
                isSuperAdmin: false,
                transitioned: result.transitioned
            });
        } catch (error) {
            console.error("Error transitioning to guest session:", error);
            return res.status(500).json({
                code: "GUEST_SESSION_FAILED",
                message: "Could not start a guest session. Please try again."
            });
        }
    }));
    app.get(
        "/analytics_back",
        methodNotAllowed("POST", "Start an accessibility scan with POST /analytics_back.")
    );
    app.post("/analytics_back", ...rateLimits.scanAbuse, asyncRoute(async(req, res)=>{
        const auditId = req.body?.audit_id || req.session?.audit_id;
        const access = await authorizeAudit(pool, req, auditId);
        if (!access.allowed) {
            return res.status(access.status).json({
                code: access.code,
                message: access.message
            });
        }
        const url = access.audit.url;
        const existingReport = await loadAuditReport(pool, access.audit.id);
        if (existingReport) {
            return res.json({ url, audit_id: access.audit.id });
        }
        if (!getCurrentDeploymentFeatures().newScansEnabled) {
            return sendFeatureUnavailable(res, "newScansEnabled");
        }
        const actorKey = getRateLimitActorKey(req, process.env);
        if (scanInProgress) {
            if (activeScanOwner === actorKey
                || activeScanAuditId === String(access.audit.id)) {
                return res.status(409).json({
                    code: "DUPLICATE_AUDIT_IN_PROGRESS",
                    message: "This audit is already in progress. Please wait for it to finish."
                });
            }
            res.set("Retry-After", "10");
            return res.status(429).json({
                code: "SCAN_BUSY",
                message: "Another accessibility scan is running. Please retry shortly.",
                retryAfterSeconds: 10
            });
        }

        let scanPolicy;
        try {
            scanPolicy = await getScanPolicy(pool, {
                targetUrl: url,
                userId: access.identity.kind === "authenticated"
                    ? access.identity.userId
                    : null,
                demoHosts
            });
        } catch (error) {
            if (error instanceof DomainAuthorizationError
                || error instanceof ScannerConfigurationError
                || error instanceof UrlSecurityError) {
                return res.status(error.status).json(
                    error instanceof UrlSecurityError
                        ? formatUrlSecurityPayload(error)
                        : { code: error.code, message: error.message }
                );
            }
            throw error;
        }

        if (!isCustomerDomainScanAllowed(scanPolicy)) {
            return res.status(403).json({
                code: "CUSTOMER_SCANNING_RESTRICTED",
                message: "Cloudflare-backed production scanning is currently restricted to approved demonstration websites while final security validation is completed."
            });
        }

        // Charge the Puppeteer scan quota only after authorization, cache lookup,
        // scanner readiness, busy/duplicate checks, and active grant verification.
        // Once execution starts below, the quota remains consumed even if the scan fails.
        const scanQuotaAllowed = await runLimiters(rateLimits.scan, req, res);
        if (!scanQuotaAllowed) {
            return;
        }

        scanInProgress = true;
        activeScanOwner = actorKey;
        activeScanAuditId = String(access.audit.id);
        let scanProxy = null;
        let scanError = null;
        let response = null;
        let reportPersistenceFailed = false;
        try {
            let report;
            if (scannerProvider === "cloudflare") {
                report = await accessibilityTest(url, {
                    scanPolicy,
                    provider: "cloudflare",
                    cloudflareConfig,
                    pinnedFetchEnabled,
                    pinnedFetchLimits
                });
            } else {
                const proxyHosts = new Set([
                    ...scanPolicy.targetHosts,
                    ...scanPolicy.resourceHosts
                ]);
                scanProxy = await startScannerProxy({ approvedHosts: proxyHosts });
                report = await accessibilityTest(url, {
                    scanPolicy,
                    proxyUrl: scanProxy.url,
                    provider: "local"
                });
                await scanProxy.close();
                scanProxy = null;
            }
            try {
                await storeAuditReport(pool, access.audit.id, report);
            } catch (error) {
                reportPersistenceFailed = true;
                throw error;
            }
            response = { status: 200, body: { url, audit_id: access.audit.id } };
        } catch (error) {
            scanError = error;
        } finally {
            try {
                if (scanProxy) {
                    await scanProxy.close();
                }
            } catch (error) {
                if (!scanError) {
                    scanError = error;
                }
                console.error("Failed to close the per-scan loopback proxy:", error);
            } finally {
                scanInProgress = false;
                activeScanOwner = null;
                activeScanAuditId = null;
            }
        }
        if (scanError) {
            if (scanError instanceof CloudflareBrowserError) {
                await rateLimits.refundScanQuota(req);
                if (scanError.code === "SCAN_BUSY") {
                    const retryAfter = scanError.retryAfterSeconds || 20;
                    res.set("Retry-After", String(retryAfter));
                    return res.status(429).json({
                        code: "SCAN_BUSY",
                        message: scanError.message,
                        retryAfterSeconds: retryAfter
                    });
                }
                scannerUnavailableUntil = Date.now() + SCANNER_RECOVERY_COOLDOWN_MS;
                console.error(
                    `[IntelliAccess] Cloudflare Browser Run failure (${scanError.code}); scan quota refunded and cooldown activated.`
                );
                return res.status(scanError.status || 503).json({
                    code: scanError.code,
                    message: scanError.message
                });
            }
            const browserInitFailure = scanError instanceof BrowserInitializationError
                || isBrowserInitializationFailure(scanError);
            if (browserInitFailure) {
                await rateLimits.refundScanQuota(req);
                scannerUnavailableUntil = Date.now() + SCANNER_RECOVERY_COOLDOWN_MS;
                console.error(
                    "[IntelliAccess] Accessibility scan aborted due to browser initialization failure; scan quota refunded and cooldown activated."
                );
                return res.status(503).json({
                    code: "BROWSER_INIT_FAILED",
                    message: "The accessibility scanning engine could not be started right now. This is an IntelliAccess service issue, not a problem with your website."
                });
            }
            console.error("Accessibility scan failed:", scanError);
            if (scanError instanceof DomainAuthorizationError
                || scanError instanceof ScannerConfigurationError
                || scanError instanceof UrlSecurityError) {
                return res.status(scanError.status).json(
                    scanError instanceof UrlSecurityError
                        ? formatUrlSecurityPayload(scanError)
                        : { code: scanError.code, message: scanError.message }
                );
            }
            if (scanError instanceof AuditReportConflictError) {
                return res.status(409).json({
                    code: "AUDIT_RESULTS_CONFLICT",
                    message: scanError.message
                });
            }
            if (scanError instanceof AuditReportTooLargeError) {
                return res.status(413).json({
                    code: "AUDIT_REPORT_TOO_LARGE",
                    message: "The accessibility report exceeds the storage limit. Try scanning fewer or smaller pages."
                });
            }
            if (reportPersistenceFailed) {
                return res.status(500).json({
                    code: "AUDIT_REPORT_PERSIST_FAILED",
                    message: "The scan completed, but its report could not be saved."
                });
            }
            const timedOut = scanError.name === "TimeoutError"
                || /timeout/i.test(scanError.message || "");
            return res.status(timedOut ? 504 : 502).json({
                code: timedOut ? "ACCESSIBILITY_SCAN_TIMEOUT" : "ACCESSIBILITY_SCAN_FAILED",
                message: timedOut
                    ? "The target took too long to scan. Please try a smaller or faster website."
                    : "The accessibility scan could not be completed."
            });
        }
        return res.status(response.status).json(response.body);
    }))
    const googleOAuthEnabled = Boolean(
        process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
    );
    const beginGoogleOAuth = (req, res, next, intent, userId = null) => {
        if (!googleOAuthEnabled) {
            return res.status(503).json({
                code: "GOOGLE_OAUTH_UNAVAILABLE",
                message: "Google sign-in is not configured."
            });
        }
        const state = issueOAuthState(req, intent, userId);
        req.session.save((error) => {
            if (error) {
                console.error("Could not save OAuth state:", error);
                return res.status(500).json({ message: "Google sign-in could not be started." });
            }
            return passport.authenticate("google", {
                scope: ["email", "profile"],
                state
            })(req, res, next);
        });
    };

    app.get("/auth/google", rateLimits.oauth, (req, res, next) => {
        beginGoogleOAuth(req, res, next, "login");
    });

    app.post("/auth/link/reauth", ...rateLimits.reauthentication, asyncRoute(async(req, res) => {
        const identity = sessionAuthFailure(req, res);
        if (!identity) {
            return;
        }
        if (identity.kind !== "authenticated" || req.session.authMethod !== "password") {
            return res.status(403).json({
                code: "NATIVE_REAUTH_REQUIRED",
                message: "Sign in with your password before linking a Google account."
            });
        }
        const password = req.body?.password;
        if (typeof password !== "string" || !password) {
            return res.status(400).json({ message: "Enter your current password to continue." });
        }
        const result = await pool.query(
            "SELECT password, verified FROM users WHERE id = $1 LIMIT 1",
            [identity.userId]
        );
        const user = result.rows[0];
        if (!user || !user.verified
            || !(await verifyPasswordHash(password, user.password, bcrypt.compare.bind(bcrypt)))) {
            return res.status(401).json({
                code: "REAUTHENTICATION_FAILED",
                message: "The current password could not be verified."
            });
        }
        const linkToken = crypto.randomBytes(32).toString("hex");
        req.session.linkReauthAt = Date.now();
        req.session.linkIntentTokenHash = crypto.createHash("sha256").update(linkToken).digest("hex");
        await saveSession(req);
        return res.set("Cache-Control", "no-store").status(200).json({ linkToken });
    }));

    app.post("/auth/google/link", rateLimits.oauth, (req, res, next) => {
        const identity = sessionAuthFailure(req, res);
        if (!identity) {
            return;
        }
        const reauthenticatedAt = req.session.linkReauthAt;
        const reauthIsRecent = Number.isFinite(reauthenticatedAt)
            && Date.now() >= reauthenticatedAt
            && Date.now() - reauthenticatedAt <= 5 * 60 * 1000;
        if (identity.kind !== "authenticated"
            || req.session.authMethod !== "password"
            || !reauthIsRecent) {
            return res.status(403).json({
                code: "RECENT_REAUTHENTICATION_REQUIRED",
                message: "Verify your password again before linking Google."
            });
        }
        const linkToken = req.body?.linkToken;
        const expectedHash = Buffer.from(req.session.linkIntentTokenHash || "", "hex");
        const suppliedHash = typeof linkToken === "string"
            ? crypto.createHash("sha256").update(linkToken).digest()
            : Buffer.alloc(0);
        if (expectedHash.length !== suppliedHash.length
            || !crypto.timingSafeEqual(expectedHash, suppliedHash)) {
            return res.status(403).json({
                code: "LINK_INTENT_INVALID",
                message: "Start Google linking again after verifying your password."
            });
        }
        delete req.session.linkIntentTokenHash;
        return beginGoogleOAuth(req, res, next, "link", identity.userId);
    });

    app.get("/auth/callback/google", (req, res, next) => {
        const pendingFlow = req.session?.oauthFlow;
        passport.authenticate("google", { session: false }, (authError, googleIdentity) => {
            const flow = consumeOAuthState(req, req.query?.state);
            const target = flow?.intent === "link" || pendingFlow?.intent === "link"
                ? (code) => `${clientUrl}/url_input?google_link=${encodeURIComponent(code)}`
                : (code) => `${clientUrl}/login?oauth=${encodeURIComponent(code)}`;
            const finishFailure = (code) => {
                if (!req.session) {
                    return res.redirect(target(code));
                }
                req.session.save((error) => {
                    if (error) {
                        console.error("Could not save OAuth failure state:", error);
                        return next(error);
                    }
                    return res.redirect(target(code));
                });
            };

            if (!flow) {
                return finishFailure("state-invalid");
            }
            if (authError || !googleIdentity) {
                if (authError) {
                    console.error("Google OAuth callback failed:", authError.message);
                }
                return finishFailure(
                    authError?.code === "GOOGLE_EMAIL_UNVERIFIED" ? "unverified-email" : "failed"
                );
            }

            const completeOAuth = async () => {
                if (flow.intent === "link") {
                    const sessionIdentity = getSessionIdentity(req);
                    const recentReauthentication = Number.isFinite(flow.reauthenticatedAt)
                        && flow.createdAt >= flow.reauthenticatedAt
                        && flow.createdAt - flow.reauthenticatedAt <= 5 * 60 * 1000
                        && Date.now() - flow.reauthenticatedAt <= 5 * 60 * 1000;
                    if (sessionIdentity.kind !== "authenticated"
                        || req.session.authMethod !== "password"
                        || sessionIdentity.userId !== flow.userId
                        || !recentReauthentication) {
                        return finishFailure("reauth-required");
                    }
                    await linkGoogleAccount(pool, sessionIdentity.userId, googleIdentity);
                    await saveSession(req);
                    return res.redirect(target("success"));
                }

                const user = await resolveGoogleAccount(pool, googleIdentity);
                await establishLoginSession(req, user, "google");
                return res.redirect(`${clientUrl}/url_input`);
            };

            completeOAuth().catch((error) => {
                if (error instanceof AccountServiceError) {
                    console.warn("Google account flow was rejected:", error.code);
                    const code = error.code === "GOOGLE_EMAIL_UNVERIFIED"
                        ? "unverified-email"
                        : error.code === "GOOGLE_LINK_REQUIRED"
                            ? "link-required"
                            : error.code.includes("LINK") || error.code.includes("IDENTITY")
                                ? "conflict"
                                : "failed";
                    return finishFailure(code);
                }
                console.error("Google account flow failed:", error);
                return next(error);
            });
        })(req, res, next);
    });

    app.get("/domain-requests", noStore, asyncRoute(async(req, res) => {
        const customer = getAuthenticatedCustomer(req);
        if (!customer.allowed) {
            return res.status(customer.status).json({
                code: customer.code,
                message: customer.message
            });
        }
        return res.status(200).json({
            requests: await listCustomerDomainRequests(pool, customer.userId)
        });
    }));
    app.post("/domain-requests", noStore, ...rateLimits.domainRequest, asyncRoute(async(req, res) => {
        const customer = getAuthenticatedCustomer(req);
        if (!customer.allowed) {
            return res.status(customer.status).json({
                code: customer.code,
                message: customer.message
            });
        }
        try {
            const request = await createDomainRequest(pool, customer.userId, req.body);
            return res.status(201).json({ request });
        } catch (error) {
            if (error instanceof DomainAuthorizationError) {
                return res.status(error.status).json({
                    code: error.code,
                    message: error.message
                });
            }
            throw error;
        }
    }));
    app.get("/admin/domain-requests", noStore, superAdminOnly, asyncRoute(async(_req, res) => {
        return res.status(200).json(await listAdminDomainRequests(pool));
    }));
    for (const action of ["approve", "reject", "revoke"]) {
        app.post(
            `/admin/domain-requests/:requestId/${action}`,
            noStore,
            ...rateLimits.persist,
            superAdminOnly,
            asyncRoute(async(req, res) => {
                try {
                    const request = await reviewDomainRequest(pool, {
                        requestId: req.params.requestId,
                        administratorId: req.superAdminUserId,
                        action,
                        input: req.body
                    });
                    return res.status(200).json({ request });
                } catch (error) {
                    if (error instanceof DomainAuthorizationError) {
                        return res.status(error.status).json({
                            code: error.code,
                            message: error.message
                        });
                    }
                    throw error;
                }
            })
        );
    }

    app.get("/urlinput", (req, res)=>{
        const identity = sessionAuthFailure(req, res);
        if (!identity) {
            return;
        }
        res.set("Cache-Control", "no-store");
        res.json({
            username: identity.kind === "authenticated" ? identity.user.username : null,
            authenticated: identity.kind === "authenticated",
            authMethod: identity.kind === "authenticated" ? req.session.authMethod : "guest",
            googleLinked: identity.kind === "authenticated" && Boolean(identity.user.google_id),
            isSuperAdmin: identity.kind === "authenticated"
                && identity.user.role === "super_admin"
        });
    })
    app.get("/audit_access", asyncRoute(async(req, res) => {
        const access = await authorizeAudit(pool, req, req.query.audit_id);
        if (!access.allowed) {
            return res.status(access.status).json({
                code: access.code,
                message: access.message
            });
        }
        return res.status(204).end();
    }));
    app.get("/analytics_data", async(req, res) => {
        const url = req.query.url;
        const audit_id = req.query.audit_id;
        try
        {
            const access = await authorizeAudit(pool, req, audit_id);
            if (!access.allowed) {
                return res.status(access.status).json({
                    code: access.code,
                    message: access.message
                });
            }
            if (url && url !== access.audit.url) {
                return res.status(400).json({
                    code: "AUDIT_URL_MISMATCH",
                    message: "The audit URL does not match the saved audit."
                });
            }
            const storedReport = await loadAuditReport(pool, access.audit.id);
            if (storedReport) {
                return res.status(200).json({
                    audit: toAnalyticsReport(storedReport.report)
                });
            }

            const result = await pool.query(
                `SELECT id, audit_id, url AS page_url, wcag_rule, severity, description,
                        html_snippet, css_target, failure_summary, help_url
                 FROM audit_results
                 WHERE audit_id = $1
                 ORDER BY id ASC`,
                [access.audit.id]
            );
            const rows = result.rows;

            // =========================================
            // GROUP RESULTS PAGE-WISE
            // =========================================

            const groupedAudit = Object.values(

                rows.reduce((acc, row) => {

                    if (!acc[row.page_url])
                    {
                        acc[row.page_url] = {
                            page: row.page_url,
                            violations: []
                        };
                    }

                    acc[row.page_url].violations.push({

                        id: row.wcag_rule,

                        impact: row.severity,

                        description: row.description,

                        helpUrl: row.help_url,

                        nodes: [
                            {
                                html: row.html_snippet,

                                target: row.css_target
                                    ? row.css_target.split(", ")
                                    : [],

                                failureSummary: row.failure_summary
                            }
                        ]
                    });

                    return acc;

                }, {})
            );

            return res.status(200).json({ audit: groupedAudit });

        }
        catch(err)
        {
            console.error("Failed to load analytics data:", err);

            res.status(500).json({
                code: "ANALYTICS_DATA_FAILED",
                message: "Analytics data could not be loaded."
            });
        }
    });
    app.post("/analytics/recommendations", ...rateLimits.ai, asyncRoute(async(req, res) => {
        const access = await authorizeAudit(pool, req, req.body?.audit_id);
        if (!access.allowed) {
            return res.status(access.status).json({
                code: access.code,
                message: access.message
            });
        }

        const report = await loadAuditReport(pool, access.audit.id);
        if (!report) {
            return res.status(404).json({
                code: "AUDIT_REPORT_NOT_FOUND",
                message: "The accessibility report is unavailable."
            });
        }

        try {
            const fixes = await getCachedRecommendations(
                pool,
                access.audit.id,
                getaccess_fixes,
                getRecommendationCacheModel(process.env)
            );
            if (fixes === null) {
                return res.status(404).json({
                    code: "AUDIT_REPORT_NOT_FOUND",
                    message: "The accessibility report is unavailable."
                });
            }
            return res.status(200).json({ fixes });
        } catch (error) {
            console.error("AI accessibility recommendations failed:", error);
            return res.status(503).json({
                code: "AI_RECOMMENDATIONS_UNAVAILABLE",
                message: "Accessibility results are available, but AI recommendations could not be generated."
            });
        }
    }));
    app.use((error, req, res, next) => {
        if (error.status === 403 && error.message === "Origin is not allowed by CORS.") {
            return res.status(403).json({ code: "CORS_ORIGIN_REJECTED", message: error.message });
        }
        console.error("Unhandled request error:", error);
        if (res.headersSent) {
            return next(error);
        }
        return res.status(500).json({
            code: "INTERNAL_SERVER_ERROR",
            message: "The server could not complete the request."
        });
    });
    const httpServer = app.listen(port, ()=>{
        console.log(`Server listening on port ${port}`)
    });
    if (scannerProxy) {
        httpServer.once("close", () => {
            scannerProxy.close().catch((error) => {
                console.error("Failed to close the loopback scanner proxy:", error);
            });
        });
    }
}

startserver().catch((error) => {
    console.error("Server startup failed:", error);
    process.exit(1);
});