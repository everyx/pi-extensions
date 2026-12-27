/**
 * pi-subagent — model selection and spawn defaults.
 *
 * Resolve the model and thinking level for one spawn:
 *   - explicit agent_spawn params win,
 *   - then the process-wide PI_SUBAGENT_MODEL / PI_SUBAGENT_THINKING defaults,
 *   - otherwise inherit the parent session's current values.
 *
 * Model specs:
 *   - undefined      → inherit the parent session model (no lookup)
 *   - "name"         → match by model id (any provider) — case-insensitive substring
 *   - "provider/id"  → prefer exact provider, then loose match
 *
 * When the requested model is unavailable the caller gets an error string
 * and returns an isError result. No implicit fallback/downgrade.
 */

import type { ModelRegistry } from "@earendil-works/pi-coding-agent";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export const SUBAGENT_MODEL_ENV = "PI_SUBAGENT_MODEL";
export const SUBAGENT_THINKING_ENV = "PI_SUBAGENT_THINKING";

export interface ResolvedModel {
	/** Canonical "provider/id" string to pass to the child pi, or undefined to inherit. */
	model?: string;
	/** Set when the user explicitly requested a model that was not found in the registry. */
	error?: string;
}

/** Normalize a model or provider token for loose matching: lowercased, punctuation flattened. */
function normalize(s: string): string {
	return s.toLowerCase().replace(/[._:]+/g, "-");
}

interface ModelLite {
	provider: string;
	id: string;
}

/**
 * Resolve `originalModel` against `registry`, falling back to `fallback` (parent model) on no match.
 *
 * `fallback` is the parent's `Model`-shaped object or undefined; we format it as `provider/id`.
 */
export function resolveModel(
	registry: ModelRegistry,
	fallback: ModelLite | undefined | null,
	originalModel?: string,
): ResolvedModel {
	const fallbackStr = fallback ? `${fallback.provider}/${fallback.id}` : undefined;

	if (!originalModel) return { model: fallbackStr };

	const available = registry.getAvailable();
	if (available.length === 0) {
		return { error: `No models available in registry.` };
	}

	const sep = originalModel.indexOf("/");
	const providerHint = sep >= 0 ? originalModel.slice(0, sep) : undefined;
	const modelName = sep >= 0 ? originalModel.slice(sep + 1) : originalModel;
	if (!modelName.trim()) {
		// "provider/" with nothing after the slash matches nothing — an
		// empty model name would otherwise be an `includes("")` truthy
		// substring match against every model.
		return { error: `Model "${originalModel}" not available.` };
	}
	const normModel = normalize(modelName);

	const matches = (m: ModelLite) =>
		normalize(`${m.provider}/${m.id}`).includes(normModel) || normalize(m.id).includes(normModel);

	if (providerHint) {
		const normProvider = normalize(providerHint);
		for (const m of available) {
			if (normalize(m.provider).includes(normProvider) && matches(m)) {
				return { model: `${m.provider}/${m.id}` };
			}
		}
	}
	for (const m of available) {
		if (matches(m)) return { model: `${m.provider}/${m.id}` };
	}

	return {
		error: `Model "${originalModel}" not available.`,
	};
}

export interface SpawnSelectionInput {
	registry: ModelRegistry;
	parentModel?: ModelLite | null;
	parentThinking?: string;
	paramModel?: string;
	paramThinking?: string;
	envModel?: string;
	envThinking?: string;
}

export type SpawnSelection =
	| { ok: true; model?: string; thinking?: string }
	| { ok: false; error: string; detail: string };

/**
 * Pick the model and thinking level for one spawn.
 *
 * Each dimension is independent: an explicit param skips the env value for
 * that dimension only, so an invalid env value never poisons a dimension the
 * caller overrode (and still fails one it did not). Env values are trimmed;
 * blank means unset. Validation is fail-loud: a bad env default produces a
 * spawn error rather than silently changing cost/quality via fallback. The
 * LLM-facing `error` stays concise while `detail` is self-contained because
 * tool cards read only `details.error`.
 */
export function resolveSpawnSelection(input: SpawnSelectionInput): SpawnSelection {
	let model: string | undefined;
	if (input.paramModel !== undefined) {
		const resolved = resolveModel(input.registry, input.parentModel, input.paramModel);
		if (resolved.error) return { ok: false, error: resolved.error, detail: resolved.error };
		model = resolved.model;
	} else {
		const envModel = input.envModel?.trim();
		if (envModel) {
			const resolved = resolveModel(input.registry, input.parentModel, envModel);
			if (resolved.error) {
				const error = resolved.error.startsWith("No models")
					? `${SUBAGENT_MODEL_ENV}="${envModel}": ${resolved.error}`
					: `${SUBAGENT_MODEL_ENV}="${envModel}" is not available.`;
				return {
					ok: false,
					error,
					detail: `${error} Fix ${SUBAGENT_MODEL_ENV}, or unset it to inherit the parent model.`,
				};
			}
			model = resolved.model;
		} else {
			model = resolveModel(input.registry, input.parentModel, undefined).model;
		}
	}

	let thinking: string | undefined;
	if (input.paramThinking !== undefined) {
		thinking = input.paramThinking;
	} else {
		const envThinking = input.envThinking?.trim();
		if (envThinking) {
			const normalized = envThinking.toLowerCase();
			if (!THINKING_LEVELS.includes(normalized as (typeof THINKING_LEVELS)[number])) {
				const error = `${SUBAGENT_THINKING_ENV}="${envThinking}" is not a valid thinking level.`;
				return {
					ok: false,
					error,
					detail: `${error} Valid values: ${THINKING_LEVELS.join(", ")}.`,
				};
			}
			thinking = normalized;
		} else {
			thinking = input.parentThinking;
		}
	}

	return { ok: true, model, thinking };
}
