// The models Claude Code offers and how they are shown. It says itself which
// ones it has, in which versions, so the names are right for the one installed.

export interface ClaudeModel {
  /** What it is chosen by: "opus", or its full name for an earlier version. */
  id: string;
  /** "Opus 5.6" */
  name: string;
  /** "claude-opus-5-6" */
  model: string;
  /** An earlier version. */
  older: boolean;
  efforts: string[];
}

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
export const EFFORT_LABEL: Record<string, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };

/** Until Claude Code first ran. */
const UNKNOWN: ClaudeModel[] = ["Opus", "Fable", "Sonnet", "Haiku"].map((name) => ({ id: name.toLowerCase(), name, model: "", older: false, efforts: EFFORTS }));

/** What can be chosen besides Claude Code's own default. */
export function modelChoices(models: ClaudeModel[]): ClaudeModel[] {
  return models.length ? models.filter((m) => m.id !== "default") : UNKNOWN;
}

/** "claude-opus-5-6" → "Opus 5.6" */
function readable(model: string): string {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?!\d)/.exec(model);
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ""}` : model;
}

/** The name of a chosen model. The empty choice is Claude Code's default, which `active` tells once it runs. */
export function modelName(models: ClaudeModel[], id: string, active: string | null = null): string {
  const choices = modelChoices(models);
  if (id) return choices.find((m) => m.id === id)?.name ?? readable(id);
  const model = active ?? models.find((m) => m.id === "default")?.model;
  return model ? (choices.find((m) => m.model === model)?.name ?? readable(model)) : "Default";
}

/** The efforts a model knows, lowest first. */
export function modelEfforts(models: ClaudeModel[], id: string): string[] {
  return (models.find((m) => m.id === (id || "default")) ?? UNKNOWN[0]).efforts;
}

/** The effort Claude works with: the chosen one, or the next lower one that the model knows. */
export function effortIn(efforts: string[], chosen: string): string | undefined {
  return efforts.filter((e) => EFFORTS.indexOf(e) <= EFFORTS.indexOf(chosen)).pop();
}
