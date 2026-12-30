export class VerificationEmailDeliveryError extends Error {
    constructor() {
        super("Verification email delivery failed.");
        this.name = "VerificationEmailDeliveryError";
    }
}

const VERIFICATION_FLOWS = new Set(["registration", "resend"]);
const VERIFICATION_FAILURE_STAGES = new Set([
    "registration-database",
    "resend-eligibility",
    "resend-token-rotation"
]);
const EMAILJS_SEND_URL = "https://api.emailjs.com/api/v1.0/email/send";
const EMAILJS_TIMEOUT_MS = 10000;
const EMAILJS_REQUIRED_SETTINGS = [
    "EMAILJS_SERVICE_ID",
    "EMAILJS_TEMPLATE_ID",
    "EMAILJS_PUBLIC_KEY",
    "EMAILJS_PRIVATE_KEY"
];

function isConfigured(value) {
    return typeof value === "string" && value.trim().length > 0;
}

function getEmailTransport(env) {
    const transport = typeof env?.EMAIL_TRANSPORT === "string"
        ? env.EMAIL_TRANSPORT.trim().toLowerCase()
        : "";
    return transport || "smtp";
}

function isEmailJsConfigured(env) {
    return EMAILJS_REQUIRED_SETTINGS.every((setting) => isConfigured(env?.[setting]));
}

export function isProductionEmailTransportReady(env) {
    return env?.EMAIL_TRANSPORT?.trim().toLowerCase() === "emailjs"
        && isEmailJsConfigured(env);
}

export function logVerificationOperationFailure(flow, stage, error) {
    if (!VERIFICATION_FLOWS.has(flow) || !VERIFICATION_FAILURE_STAGES.has(stage)) {
        throw new TypeError("A valid verification flow and failure stage are required.");
    }
    const details = { flow, stage };
    if (typeof error?.code === "string" && /^[a-z\d_-]{1,32}$/i.test(error.code)) {
        details.code = error.code;
    }
    console.error(
        "[IntelliAccess] Verification operation failed.",
        JSON.stringify(details)
    );
}

export function createVerificationTransport(nodemailer, env) {
    if (!nodemailer || typeof nodemailer.createTransport !== "function") {
        throw new TypeError("A Nodemailer instance is required.");
    }
    if (typeof env?.EMAIL !== "string" || !env.EMAIL.trim()
        || typeof env?.EMAIL_PASS !== "string" || !env.EMAIL_PASS.trim()) {
        const error = new Error("Email transport credentials are not configured.");
        error.code = "MISSING_CREDENTIALS";
        throw error;
    }
    return nodemailer.createTransport({
        service: "gmail",
        auth: {
            user: env.EMAIL,
            pass: env.EMAIL_PASS
        }
    });
}

function safeErrorDetails(flow, error, env) {
    const transport = getEmailTransport(env);
    const details = {
        flow,
        transport,
        credentialsConfigured: transport === "emailjs"
            ? isEmailJsConfigured(env)
            : transport === "smtp"
                ? isConfigured(env?.EMAIL) && isConfigured(env?.EMAIL_PASS)
                : false
    };
    if (typeof error?.code === "string" && /^[a-z\d_-]{1,32}$/i.test(error.code)) {
        details.code = error.code;
    } else if (error?.name === "TimeoutError" || error?.name === "AbortError") {
        details.code = error.name;
    }
    if (Number.isInteger(error?.status) && error.status >= 100 && error.status <= 599) {
        details.status = error.status;
    }
    if (Number.isInteger(error?.responseCode)
        && error.responseCode >= 100 && error.responseCode <= 599) {
        details.responseCode = error.responseCode;
    }
    return details;
}

async function sendWithEmailJs(env, { to, verifyingLink, fetchImpl }) {
    if (!isEmailJsConfigured(env)) {
        throw Object.assign(new Error("EmailJS transport configuration is incomplete."), {
            code: "MISSING_CREDENTIALS"
        });
    }
    if (typeof fetchImpl !== "function") {
        throw Object.assign(new Error("HTTPS email transport is unavailable."), {
            code: "HTTPS_TRANSPORT_UNAVAILABLE"
        });
    }

    const response = await fetchImpl(EMAILJS_SEND_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(EMAILJS_TIMEOUT_MS),
        body: JSON.stringify({
            service_id: env.EMAILJS_SERVICE_ID.trim(),
            template_id: env.EMAILJS_TEMPLATE_ID.trim(),
            user_id: env.EMAILJS_PUBLIC_KEY.trim(),
            accessToken: env.EMAILJS_PRIVATE_KEY.trim(),
            template_params: {
                to_email: to,
                verification_link: verifyingLink
            }
        })
    });
    if (!response?.ok) {
        throw Object.assign(new Error("EmailJS did not accept the verification message."), {
            code: "EMAILJS_HTTP_ERROR",
            status: response?.status
        });
    }
}

export async function sendVerificationEmail(nodemailer, env, {
    flow,
    to,
    username,
    clientUrl,
    token,
    fetchImpl = globalThis.fetch
}) {
    if (!VERIFICATION_FLOWS.has(flow)) {
        throw new TypeError("A valid verification email flow is required.");
    }

    const verifyingLink = `${clientUrl}/verify?token=${encodeURIComponent(token)}`;
    try {
        const transport = getEmailTransport(env);
        if (transport === "emailjs") {
            await sendWithEmailJs(env, { to, verifyingLink, fetchImpl });
        } else if (transport === "smtp") {
            if (env?.NODE_ENV === "production") {
                throw Object.assign(new Error("SMTP verification delivery is disabled in production."), {
                    code: "PRODUCTION_SMTP_DISABLED"
                });
            }
            const transporter = createVerificationTransport(nodemailer, env);
            const result = await transporter.sendMail({
                from: env.EMAIL,
                to,
                subject: "IntelliAccess account verification",
                html: `<p>Hello ${username},</p>
                       <p>Please verify your email by clicking the link below:</p>
                       <a href="${verifyingLink}">Verify Email</a>`
            });
            if (!Array.isArray(result?.accepted) || result.accepted.length === 0) {
                const error = new Error("SMTP did not accept the verification recipient.");
                error.code = "NO_RECIPIENT_ACCEPTED";
                throw error;
            }
        } else {
            throw Object.assign(new Error("The configured verification transport is unsupported."), {
                code: "UNSUPPORTED_TRANSPORT"
            });
        }
    } catch (error) {
        console.error(
            "[IntelliAccess] Verification email delivery failed.",
            JSON.stringify(safeErrorDetails(flow, error, env))
        );
        throw new VerificationEmailDeliveryError();
    }

    console.info(
        "[IntelliAccess] Verification recipient accepted by email transport.",
        JSON.stringify({ flow, transport: getEmailTransport(env) })
    );
}
