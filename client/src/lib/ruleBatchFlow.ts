export type RuleBatchManageMode = "operate" | "copy" | "edit" | "groups";
export type RuleBatchAccess = { hasRules: boolean; isOwnRuleScope: boolean };
export type RuleBatchStage = "selectRules" | "configureTarget" | "editRules" | "confirm" | "operate" | "groups";

export function ruleBatchModes(isOwnRuleScope: boolean): RuleBatchManageMode[] {
  return isOwnRuleScope ? ["operate", "copy", "edit", "groups"] : ["operate", "copy", "edit"];
}

export function ruleBatchModeAvailable(mode: RuleBatchManageMode, access: RuleBatchAccess): boolean {
  if (mode === "groups") return access.isOwnRuleScope;
  return access.hasRules;
}

export function ruleBatchStages(mode: RuleBatchManageMode): readonly RuleBatchStage[] {
  switch (mode) {
    case "copy": return ["selectRules", "configureTarget", "confirm"];
    case "edit": return ["selectRules", "editRules"];
    default: return [mode];
  }
}

export function ruleBatchCanAdvance(mode: RuleBatchManageMode, step: number, state: {
  busy: boolean; selectedRules: number; selectedTargets: number;
}) {
  if (state.busy || step < 1 || step >= ruleBatchStages(mode).length) return false;
  return state.selectedRules > 0 && (step === 1 || state.selectedTargets > 0);
}
