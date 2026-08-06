import assert from "node:assert/strict";
import { describe, it } from "node:test";

// Sample unit test — proves the Node built-in test runner is wired up and green
// on a fresh clone. Feature sub-issues (#2–#5) replace/extend this with real
// tests for their own units under tests/unit/ (and integration tests under
// tests/integration/). See the README "Testing" section.

describe("scaffold", () => {
	it("runs the Node built-in test runner", () => {
		assert.equal(1 + 1, 2);
	});

	it("supports async tests", async () => {
		const value = await Promise.resolve("ready");
		assert.equal(value, "ready");
	});
});
