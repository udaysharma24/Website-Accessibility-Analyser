import assert from "node:assert/strict";
import { test } from "node:test";
import nodemailer from "nodemailer";
import {
    createVerificationTransport,
    isProductionEmailTransportReady,
    logVerificationOperationFailure,
    sendVerificationEmail,
    VerificationEmailDeliveryError
} from "../verificationEmail.js";

const testEnv = {
    EMAIL: "sender@example.invalid",
    EMAIL_PASS: "mock-only-password"
};

const emailJsEnv = {
    NODE_ENV: "production",
    EMAIL_TRANSPORT: "emailjs",
    EMAILJS_SERVICE_ID: " service_test ",
    EMAILJS_TEMPLATE_ID: " template_test ",
    EMAILJS_PUBLIC_KEY: " public_key_test ",
    EMAILJS_PRIVATE_KEY: " private_key_test "
};

function captureConsole(method, callback) {
    const original = console[method];
    const messages = [];
    console[method] = (...args) => messages.push(args.join(" "));
    return Promise.resolve()
        .then(callback)
        .then((result) => ({ result, messages }))
        .finally(() => {
            console[method] = original;
        });
}

test("Nodemailer 11 resolves the configured Gmail service preset without sending", () => {
    const transporter = createVerificationTransport(nodemailer, testEnv);

    assert.equal(transporter.transporter.options.host, "smtp.gmail.com");
    assert.equal(transporter.transporter.options.port, 465);
    assert.equal(transporter.transporter.options.secure, true);
});

test("verification email uses the configured client origin and reports SMTP acceptance", async () => {
    let capturedMessage;
    const mockNodemailer = {
        createTransport(options) {
            assert.equal(options.service, "gmail");
            assert.equal(options.auth.user, testEnv.EMAIL);
            assert.equal(options.auth.pass, testEnv.EMAIL_PASS);
            return {
                async sendMail(message) {
                    capturedMessage = message;
                    return {
                        accepted: ["recipient@example.invalid"],
                        response: "mock SMTP accepted"
                    };
                }
            };
        }
    };
    const { messages } = await captureConsole("info", () =>
        sendVerificationEmail(mockNodemailer, testEnv, {
            flow: "registration",
            to: "recipient@example.invalid",
            username: "Test user",
            clientUrl: "http://localhost:3000",
            token: "mock-verification-token"
        })
    );

    assert.equal(capturedMessage.to, "recipient@example.invalid");
    assert.match(
        capturedMessage.html,
        /http:\/\/localhost:3000\/verify\?token=mock-verification-token/
    );
    assert.deepEqual(messages, [
        '[IntelliAccess] Verification recipient accepted by email transport. {"flow":"registration","transport":"smtp"}'
    ]);
});

test("SMTP errors surface as a generic failure and log only sanitized diagnostics", async () => {
    const sensitiveError = Object.assign(
        new Error("SMTP rejected recipient@example.invalid with secret SMTP response"),
        {
            code: "EAUTH",
            responseCode: 535,
            command: "AUTH sender@example.invalid secret-password"
        }
    );
    const mockNodemailer = {
        createTransport() {
            return { sendMail: async () => { throw sensitiveError; } };
        }
    };
    const { messages, result: rejection } = await captureConsole("error", () =>
        assert.rejects(
            sendVerificationEmail(mockNodemailer, testEnv, {
                flow: "resend",
                to: "recipient@example.invalid",
                username: "Test user",
                clientUrl: "http://localhost:3000",
                token: "mock-verification-token"
            }),
            (error) => error instanceof VerificationEmailDeliveryError
                && !error.message.includes("recipient@example.invalid")
        )
    );

    assert.equal(rejection, undefined);
    assert.deepEqual(messages, [
        '[IntelliAccess] Verification email delivery failed. {"flow":"resend","transport":"smtp","credentialsConfigured":true,"code":"EAUTH","responseCode":535}'
    ]);
    assert.doesNotMatch(messages.join(" "), /recipient@example\.invalid|secret-password|secret SMTP response/);
});

test("a sendMail result with no accepted recipient is treated as failure", async () => {
    const mockNodemailer = {
        createTransport() {
            return { sendMail: async () => ({ accepted: [], rejected: ["recipient@example.invalid"] }) };
        }
    };
    const { messages, result: rejection } = await captureConsole("error", () =>
        assert.rejects(
            sendVerificationEmail(mockNodemailer, testEnv, {
                flow: "resend",
                to: "recipient@example.invalid",
                username: "Test user",
                clientUrl: "http://localhost:3000",
                token: "mock-verification-token"
            }),
            (error) => error instanceof VerificationEmailDeliveryError
        )
    );

    assert.equal(rejection, undefined);
    assert.deepEqual(messages, [
        '[IntelliAccess] Verification email delivery failed. {"flow":"resend","transport":"smtp","credentialsConfigured":true,"code":"NO_RECIPIENT_ACCEPTED"}'
    ]);
    assert.doesNotMatch(messages.join(" "), /recipient@example\.invalid/);
});

test("missing SMTP credentials are diagnosed without exposing values", async () => {
    const { messages, result: rejection } = await captureConsole("error", () =>
        assert.rejects(
            sendVerificationEmail({ createTransport() { throw new Error("must not be called"); } }, {}, {
                flow: "registration",
                to: "recipient@example.invalid",
                username: "Test user",
                clientUrl: "http://localhost:3000",
                token: "mock-verification-token"
            }),
            (error) => error instanceof VerificationEmailDeliveryError
        )
    );

    assert.equal(rejection, undefined);
    assert.deepEqual(messages, [
        '[IntelliAccess] Verification email delivery failed. {"flow":"registration","transport":"smtp","credentialsConfigured":false,"code":"MISSING_CREDENTIALS"}'
    ]);
});

test("verification operation logs omit raw database error details", async () => {
    const sensitiveError = Object.assign(
        new Error("query contained recipient@example.invalid and secret connection string"),
        { code: "23505", detail: "private row detail" }
    );
    const { messages } = await captureConsole("error", async () => {
        logVerificationOperationFailure("resend", "resend-token-rotation", sensitiveError);
    });

    assert.deepEqual(messages, [
        '[IntelliAccess] Verification operation failed. {"flow":"resend","stage":"resend-token-rotation","code":"23505"}'
    ]);
    assert.doesNotMatch(
        messages.join(" "),
        /recipient@example\.invalid|secret connection string|private row detail/
    );
});

test("EmailJS HTTPS transport sends trimmed credentials and production verification link", async () => {
    let capturedUrl;
    let capturedOptions;
    const { messages } = await captureConsole("info", () =>
        sendVerificationEmail(
            { createTransport() { throw new Error("SMTP must not be called"); } },
            emailJsEnv,
            {
                flow: "registration",
                to: "customer@example.invalid",
                username: "Customer",
                clientUrl: "https://intelliaccess.vercel.app",
                token: "mock-token/with+chars",
                fetchImpl: async (url, options) => {
                    capturedUrl = url;
                    capturedOptions = options;
                    return { ok: true, status: 200 };
                }
            }
        )
    );

    assert.equal(capturedUrl, "https://api.emailjs.com/api/v1.0/email/send");
    assert.equal(capturedOptions.method, "POST");
    assert.equal(capturedOptions.headers["Content-Type"], "application/json");
    assert.ok(capturedOptions.signal);
    assert.deepEqual(JSON.parse(capturedOptions.body), {
        service_id: "service_test",
        template_id: "template_test",
        user_id: "public_key_test",
        accessToken: "private_key_test",
        template_params: {
            to_email: "customer@example.invalid",
            verification_link: "https://intelliaccess.vercel.app/verify?token=mock-token%2Fwith%2Bchars"
        }
    });
    assert.deepEqual(messages, [
        '[IntelliAccess] Verification recipient accepted by email transport. {"flow":"registration","transport":"emailjs"}'
    ]);
});

test("EmailJS HTTP failures and timeouts log sanitized diagnostics without secrets", async () => {
    const httpRun = await captureConsole("error", () =>
        assert.rejects(
            sendVerificationEmail({}, emailJsEnv, {
                flow: "resend",
                to: "customer@example.invalid",
                username: "Customer",
                clientUrl: "https://intelliaccess.vercel.app",
                token: "secret-token",
                fetchImpl: async () => ({ ok: false, status: 403 })
            }),
            (error) => error instanceof VerificationEmailDeliveryError
        )
    );
    assert.deepEqual(httpRun.messages, [
        '[IntelliAccess] Verification email delivery failed. {"flow":"resend","transport":"emailjs","credentialsConfigured":true,"code":"EMAILJS_HTTP_ERROR","status":403}'
    ]);
    assert.doesNotMatch(
        httpRun.messages.join(" "),
        /customer@example\.invalid|private_key_test|secret-token/
    );

    const timeoutRun = await captureConsole("error", () =>
        assert.rejects(
            sendVerificationEmail({}, emailJsEnv, {
                flow: "registration",
                to: "customer@example.invalid",
                username: "Customer",
                clientUrl: "https://intelliaccess.vercel.app",
                token: "secret-token",
                fetchImpl: async () => {
                    const error = new Error("timed out");
                    error.name = "TimeoutError";
                    throw error;
                }
            }),
            (error) => error instanceof VerificationEmailDeliveryError
        )
    );
    assert.deepEqual(timeoutRun.messages, [
        '[IntelliAccess] Verification email delivery failed. {"flow":"registration","transport":"emailjs","credentialsConfigured":true,"code":"TimeoutError"}'
    ]);
});

test("production SMTP and incomplete or unsupported transports fail closed", async () => {
    const smtpProd = await captureConsole("error", () =>
        assert.rejects(
            sendVerificationEmail(
                { createTransport() { throw new Error("must not be called"); } },
                { ...testEnv, NODE_ENV: "production" },
                {
                    flow: "registration",
                    to: "customer@example.invalid",
                    username: "Customer",
                    clientUrl: "https://intelliaccess.vercel.app",
                    token: "mock-token"
                }
            ),
            (error) => error instanceof VerificationEmailDeliveryError
        )
    );
    assert.deepEqual(smtpProd.messages, [
        '[IntelliAccess] Verification email delivery failed. {"flow":"registration","transport":"smtp","credentialsConfigured":true,"code":"PRODUCTION_SMTP_DISABLED"}'
    ]);

    const incompleteEmailJs = await captureConsole("error", () =>
        assert.rejects(
            sendVerificationEmail({}, { NODE_ENV: "production", EMAIL_TRANSPORT: "emailjs" }, {
                flow: "registration",
                to: "customer@example.invalid",
                username: "Customer",
                clientUrl: "https://intelliaccess.vercel.app",
                token: "mock-token",
                fetchImpl: async () => { throw new Error("must not be called"); }
            }),
            (error) => error instanceof VerificationEmailDeliveryError
        )
    );
    assert.deepEqual(incompleteEmailJs.messages, [
        '[IntelliAccess] Verification email delivery failed. {"flow":"registration","transport":"emailjs","credentialsConfigured":false,"code":"MISSING_CREDENTIALS"}'
    ]);

    const unsupported = await captureConsole("error", () =>
        assert.rejects(
            sendVerificationEmail({}, { ...testEnv, EMAIL_TRANSPORT: "unknown" }, {
                flow: "registration",
                to: "customer@example.invalid",
                username: "Customer",
                clientUrl: "https://intelliaccess.vercel.app",
                token: "mock-token"
            }),
            (error) => error instanceof VerificationEmailDeliveryError
        )
    );
    assert.deepEqual(unsupported.messages, [
        '[IntelliAccess] Verification email delivery failed. {"flow":"registration","transport":"unknown","credentialsConfigured":false,"code":"UNSUPPORTED_TRANSPORT"}'
    ]);

    assert.equal(isProductionEmailTransportReady(emailJsEnv), true);
    assert.equal(isProductionEmailTransportReady({ ...emailJsEnv, EMAILJS_PRIVATE_KEY: "   " }), false);
    assert.equal(isProductionEmailTransportReady({ ...testEnv, NODE_ENV: "production" }), false);
    assert.equal(isProductionEmailTransportReady({ ...emailJsEnv, EMAIL_TRANSPORT: "smtp" }), false);
});
