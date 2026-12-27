import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { resolveSpawnSelection, SUBAGENT_MODEL_ENV, SUBAGENT_THINKING_ENV, THINKING_LEVELS } from "../model.js";

function stubRegistry(models: { provider: string; id: string }[]): ModelRegistry {
	return {
		getAvailable: () => models as unknown as ReturnType<ModelRegistry["getAvailable"]>,
		find: () => undefined,
	} as unknown as ModelRegistry;
}

const parentModel = { provider: "anthropic", id: "claude-sonnet-4" };
const parentThinking = "medium";
const registry = stubRegistry([
	{ provider: "anthropic", id: "claude-sonnet-4" },
	{ provider: "openai", id: "gpt-4o" },
	{ provider: "google", id: "gemini-2.0-flash" },
]);

function select(overrides: Partial<Parameters<typeof resolveSpawnSelection>[0]> = {}) {
	return resolveSpawnSelection({
		registry,
		parentModel,
		parentThinking,
		...overrides,
	});
}

describe("resolveSpawnSelection — defaults and precedence", () => {
	it("inherits the parent model and thinking level when nothing is configured", () => {
		assert.deepEqual(select(), {
			ok: true,
			model: "anthropic/claude-sonnet-4",
			thinking: "medium",
		});
	});

	it("uses env defaults when no explicit params are passed", () => {
		assert.deepEqual(select({ envModel: "google/gemini-2.0-flash", envThinking: "low" }), {
			ok: true,
			model: "google/gemini-2.0-flash",
			thinking: "low",
		});
	});

	it("resolves an env model through the registry like a param", () => {
		const r = select({ envModel: "gemini" });
		assert.deepEqual(r, { ok: true, model: "google/gemini-2.0-flash", thinking: "medium" });
	});

	it("lets explicit params override env defaults per dimension", () => {
		const r = select({
			paramModel: "openai/gpt-4o",
			envModel: "google/gemini-2.0-flash",
			envThinking: "low",
		});
		assert.deepEqual(r, { ok: true, model: "openai/gpt-4o", thinking: "low" });

		const r2 = select({
			paramThinking: "max",
			envModel: "google/gemini-2.0-flash",
			envThinking: "low",
		});
		assert.deepEqual(r2, { ok: true, model: "google/gemini-2.0-flash", thinking: "max" });
	});

	it("treats blank and whitespace env values as unset", () => {
		assert.deepEqual(select({ envModel: "   ", envThinking: "  " }), {
			ok: true,
			model: "anthropic/claude-sonnet-4",
			thinking: "medium",
		});
	});

	it("trims the env model and normalizes env thinking case/whitespace", () => {
		assert.deepEqual(select({ envModel: "  openai/gpt-4o  ", envThinking: "  HIGH  " }), {
			ok: true,
			model: "openai/gpt-4o",
			thinking: "high",
		});
	});

	it("keeps working when the parent has no model or thinking level", () => {
		assert.deepEqual(select({ parentModel: null, parentThinking: undefined }), {
			ok: true,
			model: undefined,
			thinking: undefined,
		});
		assert.deepEqual(
			select({ parentModel: null, parentThinking: undefined, envModel: "gpt-4o", envThinking: "minimal" }),
			{
				ok: true,
				model: "openai/gpt-4o",
				thinking: "minimal",
			},
		);
	});
});

describe("resolveSpawnSelection — env validation is per knob and fail-loud", () => {
	const badModel = "nonexistent-model";
	const badThinking = "turbo";

	it("explicit model skips an invalid env model but still uses a valid env thinking", () => {
		const r = select({
			paramModel: "openai/gpt-4o",
			envModel: badModel,
			envThinking: "low",
		});
		assert.deepEqual(r, { ok: true, model: "openai/gpt-4o", thinking: "low" });
	});

	it("explicit thinking skips an invalid env thinking but still uses a valid env model", () => {
		const r = select({
			paramThinking: "high",
			envModel: "google/gemini-2.0-flash",
			envThinking: badThinking,
		});
		assert.deepEqual(r, { ok: true, model: "google/gemini-2.0-flash", thinking: "high" });
	});

	it("explicit model does not skip an invalid env thinking when thinking is omitted", () => {
		const r = select({ paramModel: "openai/gpt-4o", envModel: badModel, envThinking: badThinking });
		assert.equal(r.ok, false);
		if (r.ok) return;
		assert.ok(r.error.includes(SUBAGENT_THINKING_ENV));
		assert.ok(r.error.includes(badThinking));
	});

	it("explicit thinking does not skip an invalid env model when model is omitted", () => {
		const r = select({ paramThinking: "high", envModel: badModel, envThinking: badThinking });
		assert.equal(r.ok, false);
		if (r.ok) return;
		assert.ok(r.error.includes(SUBAGENT_MODEL_ENV));
		assert.ok(r.error.includes(badModel));
	});

	it("fails on an unavailable env model, naming the env var and value", () => {
		const r = select({ envModel: badModel });
		assert.equal(r.ok, false);
		if (r.ok) return;
		assert.equal(r.error, `${SUBAGENT_MODEL_ENV}="${badModel}" is not available.`);
		assert.ok(r.detail.includes(SUBAGENT_MODEL_ENV));
		assert.match(r.detail, /unset/i);
	});

	it("fails on an empty registry when the model came from the env, naming the env var", () => {
		const r = select({ registry: stubRegistry([]), envModel: "anything" });
		assert.equal(r.ok, false);
		if (r.ok) return;
		assert.ok(r.error.includes(SUBAGENT_MODEL_ENV));
		assert.match(r.error, /No models available in registry\./);
	});

	it("keeps the existing explicit-model error free of env wording", () => {
		const r = select({ paramModel: badModel });
		assert.equal(r.ok, false);
		if (r.ok) return;
		assert.equal(r.error, `Model "${badModel}" not available.`);
		assert.equal(r.detail, r.error);
		assert.ok(!r.error.includes(SUBAGENT_MODEL_ENV));
	});

	it("fails on an invalid env thinking level, naming the var/value and listing valid levels", () => {
		const r = select({ envThinking: badThinking });
		assert.equal(r.ok, false);
		if (r.ok) return;
		assert.equal(r.error, `${SUBAGENT_THINKING_ENV}="${badThinking}" is not a valid thinking level.`);
		assert.ok(r.detail.includes(r.error));
		for (const level of THINKING_LEVELS) assert.ok(r.detail.includes(level));
	});
});
