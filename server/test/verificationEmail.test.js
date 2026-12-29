import assert from "node:assert/strict";
import { test } from "node:test";
import nodemailer from "nodemailer";
import {
    createVerificationTransport,
    logVerificationOperationFailure,
    sendVerificationEmail,
    VerificationEmailDeliveryError
} from "../verificationEmail.js";

const testEnv = {
    EMAIL: "sender@example.invalid",
    EMAIL_PASS: "mock-only-password"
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
        '[IntelliAccess] Verification recipient accepted by SMTP transport. {"flow":"registration"}'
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
        '[IntelliAccess] Verification email delivery failed. {"flow":"resend","credentialsConfigured":true,"code":"EAUTH","responseCode":535}'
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
        '[IntelliAccess] Verification email delivery failed. {"flow":"resend","credentialsConfigured":true,"code":"NO_RECIPIENT_ACCEPTED"}'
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
        '[IntelliAccess] Verification email delivery failed. {"flow":"registration","credentialsConfigured":false,"code":"MISSING_CREDENTIALS"}'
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
