import { splitKnownThinkingSuffix } from "./model-info.ts";

const INHERIT_MODEL = "inherit";

/** Storm, 2026-12-08: Fable has its own scarce allowance on his Claude plan, so no subagent may run on it. */
const FABLE_PATTERN = /fable/i;
const MAX_LISTED_CHOICES = 20;

/** True for any Fable model id: any provider prefix, any case, with or without a thinking suffix. */
export function isFableModel(model: string | undefined): boolean {
	if (!model) return false;
	return FABLE_PATTERN.test(splitKnownThinkingSuffix(model.trim()).baseModel);
}

/** The refusal for a child that would run on a Fable model; lists the non-Fable registry models the caller can pass instead. */
export function fableRefusal(subject: string, model: string, availableModels?: ReadonlyArray<{ fullId: string }>): string {
	// The refused model's own provider first: the likeliest replacement for the caller.
	const provider = model.includes("/") ? model.slice(0, model.indexOf("/") + 1) : undefined;
	const sameProvider = (id: string) => provider !== undefined && id.startsWith(provider);
	const choices = (availableModels ?? []).map((entry) => entry.fullId).filter((id) => !isFableModel(id))
		.sort((left, right) => Number(sameProvider(right)) - Number(sameProvider(left)) || left.localeCompare(right));
	const shown = choices.slice(0, MAX_LISTED_CHOICES);
	const more = choices.length > shown.length ? ` and ${choices.length - shown.length} more (subagent action "models" lists them all)` : "";
	const list = shown.length ? ` Valid choices: ${shown.join(", ")}${more}.` : "";
	return `Fable subagents are not allowed (Storm, 2026-12-08): ${subject} would run on '${model}'. Pass an explicit non-Fable model as provider/id.${list}`;
}

export function assertNotFableModel(model: string | undefined, subject: string, availableModels?: ReadonlyArray<{ fullId: string }>): void {
	if (model && isFableModel(model)) throw new Error(fableRefusal(subject, model, availableModels));
}

function requestedBase(model: string | false | undefined): string {
	const base = typeof model === "string" ? splitKnownThinkingSuffix(model.trim()).baseModel : "";
	return base === INHERIT_MODEL ? "" : base;
}

/**
 * Checks one child before launch from what the caller can see: its own model, else its agent's model, else the
 * parent session's model (Pi children only; external CLIs never inherit it). Returns the refusal, if any.
 */
export function fableChildLaunchError(input: {
	subject: string;
	model?: string;
	agent?: { model?: string | false; runner?: { type?: string } };
	parentModel?: { provider: string; id: string };
	availableModels?: ReadonlyArray<{ fullId: string }>;
}): string | undefined {
	if (requestedBase(input.model)) return isFableModel(input.model) ? fableRefusal(input.subject, input.model!.trim(), input.availableModels) : undefined;
	const agentModel = input.agent?.model;
	if (requestedBase(agentModel)) return isFableModel(agentModel as string) ? fableRefusal(`${input.subject}, through its agent definition,`, (agentModel as string).trim(), input.availableModels) : undefined;
	if (input.agent?.runner?.type === "external-cli" || input.agent?.runner?.type === "external-job" || !input.parentModel) return undefined;
	const parent = `${input.parentModel.provider}/${input.parentModel.id}`;
	return isFableModel(parent) ? fableRefusal(`${input.subject}, inheriting the parent session's model,`, parent, input.availableModels) : undefined;
}
