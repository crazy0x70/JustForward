export function pruneForwardRuleErrorNotifyCache(_now = Date.now()) {
  return 0;
}

export function shouldNotifyForwardRuleError(_ruleId: number, _message?: string | null, _now = Date.now()) {
  return false;
}

export function isCurrentForwardRuleError(_current: any, _reported: any) {
  return false;
}

export async function notifyForwardRuleError(_payload: any) {
  return false;
}
