import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { getCompactEnabled, setCompactEnabled } from "../compact.js";

afterEach(() => setCompactEnabled(false));

describe("compact flag", () => {
	it("defaults off", () => {
		assert.equal(getCompactEnabled(), false);
	});

	it("get/set round-trips", () => {
		setCompactEnabled(true);
		assert.equal(getCompactEnabled(), true);
		setCompactEnabled(false);
		assert.equal(getCompactEnabled(), false);
	});

	it("is backed by globalThis[Symbol.for(@everyx/pi-ui:compact)]", () => {
		const key = Symbol.for("@everyx/pi-ui:compact");
		setCompactEnabled(true);
		const holder = (globalThis as unknown as Record<symbol, { enabled: boolean }>)[key];
		assert.ok(holder, "holder exists on globalThis");
		assert.equal(holder.enabled, true);
		// Writing through the global holder is visible via the getter (same object).
		holder.enabled = false;
		assert.equal(getCompactEnabled(), false);
		setCompactEnabled(true);
		assert.equal(holder.enabled, true);
	});

	it("reset to false restores the default", () => {
		setCompactEnabled(true);
		setCompactEnabled(false);
		assert.equal(getCompactEnabled(), false);
	});
});
