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
    const details = {
        flow,
        credentialsConfigured: Boolean(
            typeof env?.EMAIL === "string" && env.EMAIL.trim()
            && typeof env?.EMAIL_PASS === "string" && env.EMAIL_PASS.trim()
        )
    };
    if (typeof error?.code === "string" && /^[a-z\d_-]{1,32}$/i.test(error.code)) {
        details.code = error.code;
    }
    if (Number.isInteger(error?.responseCode)
        && error.responseCode >= 100 && error.responseCode <= 599) {
        details.responseCode = error.responseCode;
    }
    return details;
}

export async function sendVerificationEmail(nodemailer, env, {
    flow,
    to,
    username,
    clientUrl,
    token
}) {
    if (!VERIFICATION_FLOWS.has(flow)) {
        throw new TypeError("A valid verification email flow is required.");
    }

    const verifyingLink = `${clientUrl}/verify?token=${encodeURIComponent(token)}`;
    try {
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
    } catch (error) {
        console.error(
            "[IntelliAccess] Verification email delivery failed.",
            JSON.stringify(safeErrorDetails(flow, error, env))
        );
        throw new VerificationEmailDeliveryError();
    }

    console.info(
        "[IntelliAccess] Verification recipient accepted by SMTP transport.",
        JSON.stringify({ flow })
    );
}
