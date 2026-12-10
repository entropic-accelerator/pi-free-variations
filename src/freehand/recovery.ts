import { defineDoc, type SubmissionId } from '@earendil-works/pi-durable';
export const RecoveryDoc = defineDoc<{ continuation: SubmissionId | null; failed: SubmissionId | null; rejectedRevision: number | null }>({
  kind: 'pi-freehand.recovery', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({ continuation: null, failed: null, rejectedRevision: null }), checkpointWhen: () => true,
});

/** Deliberately narrower than upstream's blanket HTTP 400 rollback. Never infer attribution from status alone. */
export function rejectsEditedHistory(detail: string): boolean {
  if (/auth|api.?key|rate.?limit|quota|billing|overload|timeout|timed out|network|context.{0,20}(?:length|window|size)|maximum context|too many tokens|input token count.*exceed|token.{0,30}limit|prompt is too long|reasoning_effort|\beffort\b|max_tokens|temperature|tool(?:s|_choice)\b/i.test(detail)) return false;
  const statusMatch = detail.match(/\((\d{3})\):|\bHTTP (\d{3})\b|^(\d{3}):/i);
  const status = statusMatch ? Number(statusMatch[1] ?? statusMatch[2] ?? statusMatch[3]) : undefined;
  if (status !== undefined && ![200, 400, 422].includes(status)) return false;
  if (!/(?:\((?:400|422)\)|\bHTTP (?:400|422)\b|^(?:400|422):|invalid_request_error|validation_error)/i.test(detail)) return false;
  return /no tool call found for function call output|tool_use.*tool_result|tool_result.*tool_use|(?:messages|input)(?:\[\d+\]|\.\d+).*content.*(?:invalid|missing|unknown)|invalid.*(?:image|thinking signature)|(?:image data|thinking signature).*(?:invalid|decode)/i.test(detail);
}
