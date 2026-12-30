import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { closeBrowserAndWait } from "../accessibilityTest.js";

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
