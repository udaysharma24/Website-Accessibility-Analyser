import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import {
    BrowserInitializationError,
    closeBrowserAndWait,
    isBrowserInitializationFailure,
    probeBrowserLaunch
} from "../accessibilityTest.js";

test("browser cleanup waits for process exit after a timed-out close", async () => {
    const browserProcess = new EventEmitter();
    browserProcess.exitCode = null;
    browserProcess.signalCode = null;
    const signals = [];
    browserProcess.kill = (signal) => {
        signals.push(signal);
        if (signal === "SIGKILL") {
            browserProcess.signalCode = signal;
            setImmediate(() => browserProcess.emit("exit", null, signal));
        }
        return true;
    };

    await assert.rejects(
        closeBrowserAndWait({
            close: () => new Promise(() => {}),
            process: () => browserProcess
        }, { closeTimeoutMs: 5, terminateGraceMs: 5 }),
        /shutdown timed out/
    );

    assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
    assert.equal(browserProcess.signalCode, "SIGKILL");
});

test("isBrowserInitializationFailure distinguishes Render sandbox crashes from target errors", () => {
    const renderError = new Error(
        "Failed to launch the browser process: Code: null\nFATAL:sandbox/linux/services/credentials.cc:131 Check failed: . : Permission denied (13)"
    );
    assert.equal(isBrowserInitializationFailure(renderError), true);
    assert.equal(isBrowserInitializationFailure(new BrowserInitializationError()), true);
    assert.equal(isBrowserInitializationFailure(new Error("Could not find Chrome")), true);
    assert.equal(isBrowserInitializationFailure(new Error("Navigation timeout of 30000 ms exceeded")), false);
    assert.equal(isBrowserInitializationFailure(new Error("net::ERR_NAME_NOT_RESOLVED")), false);
});

test("probeBrowserLaunch validates sandboxed launch, closes browser, and never falls back to --no-sandbox", async () => {
    let closed = false;
    let receivedArgs = [];
    const okResult = await probeBrowserLaunch({
        proxyUrl: "http://127.0.0.1:43125",
        launch: async (options) => {
            receivedArgs = options.args;
            return {
                close: async () => { closed = true; },
                process: () => ({ exitCode: 0, signalCode: null })
            };
        }
    });
    assert.equal(okResult.ready, true);
    assert.equal(okResult.reason, null);
    assert.equal(closed, true);
    assert.equal(receivedArgs.some((arg) => arg.includes("no-sandbox")), false);
    assert.equal(receivedArgs.some((arg) => arg.includes("disable-setuid-sandbox")), false);

    let launchAttempts = 0;
    const failResult = await probeBrowserLaunch({
        proxyUrl: "http://127.0.0.1:43125",
        launch: async () => {
            launchAttempts += 1;
            throw new Error(
                "Failed to launch the browser process: Code: null\nFATAL:sandbox/linux/services/credentials.cc:131 Check failed: . : Permission denied (13)\nReceived signal 6"
            );
        }
    });
    assert.equal(launchAttempts, 1);
    assert.equal(failResult.ready, false);
    assert.equal(failResult.reason, "linux_sandbox_permission_denied");
    assert.equal(failResult.error instanceof BrowserInitializationError, true);
    assert.equal(failResult.error.code, "BROWSER_INIT_FAILED");
    assert.equal(failResult.error.status, 503);
    assert.equal(failResult.error.isInfrastructureFailure, true);
});
