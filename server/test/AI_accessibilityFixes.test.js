import assert from "node:assert/strict";
import { test } from "node:test";
import getRecommendations, {
    AI_RECOMMENDATION_MODEL,
    DEFAULT_FALLBACK_MODEL,
    DEFAULT_PRIMARY_MODEL,
    getRecommendationCacheModel,
    getRecommendationModels,
    validateRecommendations
} from "../AI_accessibilityFixes.js";

const report = [{
    page: "https://owned.example/",
    violations: [{
        help: "Images need text alternatives.",
        impact: "serious",
        description: "A page-derived description.",
        helpUrl: "https://owned.example/accessibility",
        nodes: [{ target: ["img.hero"], failureSummary: "Add an alt attribute." }]
    }]
}];

function mockClient(responses) {
    const requests = [];
    return {
        requests,
        models: {
            async generateContent(request) {
                requests.push(request);
                const response = responses.shift();
                if (response instanceof Error) throw response;
                return response;
            }
        }
    };
}

function response(text, finishReason = "STOP") {
    return { text, candidates: [{ finishReason }] };
}

const validJson = JSON.stringify([
    { issue: "Missing alternative text", fix: "Add meaningful alt text to the image." }
]);

test("Gemini uses SDK structured JSON output with a schema and preserves the frontend contract", async () => {
    const client = mockClient([response(validJson)]);
    const fixes = await getRecommendations(report, { client });

    assert.deepEqual(fixes, JSON.parse(validJson));
    assert.equal(client.requests.length, 1);
    assert.equal(client.requests[0].model, AI_RECOMMENDATION_MODEL);
    assert.equal(client.requests[0].config.responseMimeType, "application/json");
    assert.equal(client.requests[0].config.responseSchema.type, "ARRAY");
    assert.deepEqual(
        client.requests[0].config.responseSchema.items.required,
        ["issue", "fix"]
    );
    assert.equal(client.requests[0].config.httpOptions.timeout, 20000);
    assert.equal(client.requests[0].config.temperature, undefined);
    assert.match(client.requests[0].contents, /untrusted website-derived data/i);
});

test("a malformed control character is not stripped and gets one bounded retry", async () => {
    const malformed = '[{"issue":"Image text","fix":"Line one\nLine two"}]';
    const client = mockClient([response(malformed), response(validJson)]);
    const pauses = [];
    const fixes = await getRecommendations(report, {
        client,
        pause: async (milliseconds) => pauses.push(milliseconds)
    });

    assert.deepEqual(fixes, JSON.parse(validJson));
    assert.equal(client.requests.length, 2);
    assert.deepEqual(pauses, [250]);
});

test("an enclosing markdown JSON fence is accepted without modifying JSON contents", async () => {
    const client = mockClient([response(`\`\`\`json\n${validJson}\n\`\`\``)]);
    assert.deepEqual(
        await getRecommendations(report, { client }),
        JSON.parse(validJson)
    );
    assert.equal(client.requests.length, 1);
});

test("truncated output and invalid schema responses retry at most once", async () => {
    const truncatedClient = mockClient([
        response('[{"issue":"Missing', "MAX_TOKENS"),
        response(validJson)
    ]);
    assert.deepEqual(
        await getRecommendations(report, {
            client: truncatedClient,
            pause: async () => {}
        }),
        JSON.parse(validJson)
    );
    assert.equal(truncatedClient.requests.length, 2);

    const invalidClient = mockClient([
        response('[{"issue":"Missing fix"}]'),
        response('[{"issue":"Missing fix"}]')
    ]);
    await assert.rejects(
        getRecommendations(report, { client: invalidClient, pause: async () => {} }),
        { message: "AI accessibility recommendations could not be generated." }
    );
    assert.equal(invalidClient.requests.length, 2);
});

test("empty recommendations are valid but empty provider responses are retried then rejected", async () => {
    assert.deepEqual(
        await getRecommendations(report, { client: mockClient([response("[]")]) }),
        []
    );

    const client = mockClient([response(""), response("")]);
    await assert.rejects(
        getRecommendations(report, { client, pause: async () => {} }),
        /could not be generated/
    );
    assert.equal(client.requests.length, 2);
});

test("transient provider failures switch to the fallback model, while rate limiting is not retried", async () => {
    const transient = Object.assign(new Error("temporary upstream failure"), {
        status: 503
    });
    const transientClient = mockClient([transient, response(validJson)]);
    const pauses = [];
    assert.deepEqual(
        await getRecommendations(report, {
            client: transientClient,
            pause: async (ms) => pauses.push(ms)
        }),
        JSON.parse(validJson)
    );
    assert.equal(transientClient.requests.length, 2);
    assert.equal(transientClient.requests[0].model, DEFAULT_PRIMARY_MODEL);
    assert.equal(transientClient.requests[1].model, DEFAULT_FALLBACK_MODEL);
    assert.deepEqual(pauses, []);

    const limited = Object.assign(new Error("provider response must not be logged"), {
        status: 429
    });
    const limitedClient = mockClient([limited, response(validJson)]);
    await assert.rejects(
        getRecommendations(report, { client: limitedClient, pause: async () => {} }),
        /could not be generated/
    );
    assert.equal(limitedClient.requests.length, 1);
});

test("model configuration supports env overrides and switches on 504 and timeout errors within a bounded deadline", async () => {
    assert.deepEqual(getRecommendationModels({}), {
        primaryModel: DEFAULT_PRIMARY_MODEL,
        fallbackModel: DEFAULT_FALLBACK_MODEL
    });
    assert.deepEqual(getRecommendationModels({
        GEMINI_PRIMARY_MODEL: " gemini-3.5-flash-lite ",
        GEMINI_FALLBACK_MODEL: " none "
    }), {
        primaryModel: "gemini-3.5-flash-lite",
        fallbackModel: null
    });
    assert.equal(
        getRecommendationCacheModel({
            GEMINI_PRIMARY_MODEL: "primary-model",
            GEMINI_FALLBACK_MODEL: "fallback-model"
        }),
        "primary-model|fallback-model"
    );

    const ticks = [0, 0, 18000, 18000];
    const timeoutClient = mockClient([
        Object.assign(new Error("timed out"), { name: "TimeoutError" }),
        response(validJson)
    ]);
    assert.deepEqual(
        await getRecommendations(report, {
            client: timeoutClient,
            primaryModel: "primary-model",
            fallbackModel: "fallback-model",
            totalDeadlineMs: 25000,
            attemptTimeoutMs: 20000,
            now: () => ticks.shift() ?? 18000,
            pause: async () => { throw new Error("must not sleep before fallback switch"); }
        }),
        JSON.parse(validJson)
    );
    assert.equal(timeoutClient.requests.length, 2);
    assert.equal(timeoutClient.requests[0].model, "primary-model");
    assert.equal(timeoutClient.requests[0].config.httpOptions.timeout, 20000);
    assert.equal(timeoutClient.requests[1].model, "fallback-model");
    assert.equal(timeoutClient.requests[1].config.httpOptions.timeout, 7000);

    const exhaustedTicks = [0, 0, 31000];
    const exhaustedClient = mockClient([
        Object.assign(new Error("gateway timeout"), { status: 504 }),
        response(validJson)
    ]);
    await assert.rejects(
        getRecommendations(report, {
            client: exhaustedClient,
            primaryModel: "primary-model",
            fallbackModel: "fallback-model",
            totalDeadlineMs: 30000,
            now: () => exhaustedTicks.shift() ?? 31000,
            pause: async () => {}
        }),
        { message: "AI accessibility recommendations could not be generated." }
    );
    assert.equal(exhaustedClient.requests.length, 1);

    const bothFailClient = mockClient([
        Object.assign(new Error("primary unavailable"), { status: 503 }),
        Object.assign(new Error("fallback timeout"), { status: 504 })
    ]);
    await assert.rejects(
        getRecommendations(report, {
            client: bothFailClient,
            primaryModel: "primary-model",
            fallbackModel: "fallback-model",
            pause: async () => {}
        }),
        { message: "AI accessibility recommendations could not be generated." }
    );
    assert.equal(bothFailClient.requests.length, 2);
    assert.equal(bothFailClient.requests[0].model, "primary-model");
    assert.equal(bothFailClient.requests[1].model, "fallback-model");
});

test("provider failures log bounded diagnostics without report data or credentials", async () => {
    const providerError = Object.assign(new Error(JSON.stringify({
        error: {
            code: 504,
            status: "DEADLINE_EXCEEDED",
            message: "Deadline expired for A page-derived description. test-secret-api-key"
        }
    })), { status: 504 });
    const client = mockClient([providerError, response(validJson)]);
    const originalError = console.error;
    const logged = [];
    console.error = (...args) => logged.push(args);
    try {
        assert.deepEqual(
            await getRecommendations(report, {
                client,
                apiKey: "test-secret-api-key",
                pause: async () => {}
            }),
            JSON.parse(validJson)
        );
    } finally {
        console.error = originalError;
    }

    assert.equal(logged.length, 1);
    assert.equal(logged[0][0], "Gemini recommendation provider failure:");
    assert.deepEqual(logged[0][1], {
        status: 504,
        category: "DEADLINE_EXCEEDED",
        message: "Deadline expired for [report-data-redacted] [redacted]",
        model: AI_RECOMMENDATION_MODEL,
        attempt: 1,
        retryable: true,
        willRetry: true
    });
    assert.doesNotMatch(JSON.stringify(logged), /test-secret-api-key|A page-derived description/);
});

test("recommendations have bounded count, fields, and text lengths", () => {
    assert.throws(() => validateRecommendations([{
        issue: "x".repeat(1001),
        fix: "A fix"
    }]));
    assert.throws(() => validateRecommendations([
        { issue: "Issue", fix: "x".repeat(4001) }
    ]));
    assert.throws(() => validateRecommendations(
        Array.from({ length: 31 }, () => ({ issue: "Issue", fix: "Fix" }))
    ));
    assert.throws(() => validateRecommendations([{
        issue: "Issue",
        fix: "Fix",
        extra: "unexpected"
    }]));
});
