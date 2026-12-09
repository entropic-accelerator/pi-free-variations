import { createHash } from 'node:crypto';
import { getEncoding } from 'js-tiktoken';

export const TASK = 'Reply with OK.';
export const TOKENIZER = { package: 'js-tiktoken', version: '1.0.21', encoding: 'o200k_base' };
const encoding = getEncoding(TOKENIZER.encoding);
export const sha256 = (text) => createHash('sha256').update(text).digest('hex');
export const countTokens = (text) => encoding.encode(text, [], []).length;

/** Stable key order, no whitespace; array order and every field/value are preserved. */
export function canonicalJson(value) {
  const sorted = (v) => Array.isArray(v) ? v.map(sorted)
    : v !== null && typeof v === 'object'
      ? Object.fromEntries(Object.keys(v).sort().map((key) => [key, sorted(v[key])])) : v;
  return JSON.stringify(sorted(value));
}

/** Narrow OpenAI Responses parser. Refuse changed shapes instead of silently undercounting. */
export function extractSurface(body, task = TASK) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.input)) throw new Error('Expected a Responses request with input[]');
  const instructions = [];
  const tools = [];
  const users = [];
  const text = (content) => {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) throw new Error('Unsupported message content');
    return content.map((part) => {
      if (!['text', 'input_text'].includes(part.type) || typeof part.text !== 'string') throw new Error('Non-text content is outside this audit');
      return part.text;
    }).join('\n\n');
  };
  const declarations = (value) => {
    if (!Array.isArray(value)) throw new Error('Tool declarations must be an array');
    for (const tool of value) {
      if (tool.type !== 'function' || typeof tool.name !== 'string' || typeof tool.description !== 'string'
        || !tool.parameters || typeof tool.parameters !== 'object') throw new Error('Unsupported tool definition');
      tools.push(tool);
    }
  };
  if (body.instructions !== undefined) instructions.push(text(body.instructions));
  if (body.tools !== undefined) declarations(body.tools);
  for (const item of body.input) {
    if (item.type === 'configuration_update') {
      // Current Pi carries reasoning effort in-band; it is configuration, not prompt text.
      if (Object.keys(item).some((key) => !['type', 'reasoning'].includes(key))
        || !item.reasoning || Object.keys(item.reasoning).some((key) => key !== 'effort')
        || typeof item.reasoning.effort !== 'string') throw new Error('Unsupported configuration update');
    } else if (item.type === 'additional_tools') {
      if (item.content !== undefined) throw new Error('Unexpected additional_tools content');
      declarations(item.tools);
    } else if (['system', 'developer'].includes(item.role)) instructions.push(text(item.content));
    else if (item.role === 'user') users.push(text(item.content));
    else throw new Error(`Unexpected first-request item: ${item.type ?? item.role}`);
  }
  if (users.length !== 1 || users[0] !== task) throw new Error('Request does not contain exactly the common user message');
  if (!instructions.length || !tools.length) throw new Error('Missing instructions or tools');
  if (new Set(tools.map((tool) => tool.name)).size !== tools.length) throw new Error('Duplicate tool declarations need explicit accounting');
  return { instructions: instructions.filter(Boolean).join('\n\n'), tools };
}

/** Normalize only declared environmental paths and per-session cache identity. */
export function normalizeRequest(body, replacements) {
  const pairs = [...replacements].sort(([a], [b]) => b.length - a.length);
  const visit = (v) => {
    if (typeof v === 'string') return pairs.reduce((s, [from, to]) => s.split(from).join(to), v);
    if (Array.isArray(v)) return v.map(visit);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, val]) => [
      k, k === 'prompt_cache_key' ? '<session-id>' : visit(val),
    ]));
    return v;
  };
  return visit(body);
}

export function measureRequest(body) {
  const surface = extractSurface(body);
  const instructions = surface.instructions;
  const toolSchemas = canonicalJson(surface.tools);
  const instructionTokens = countTokens(instructions);
  const toolSchemaTokens = countTokens(toolSchemas);
  return {
    instructionTokens, toolSchemaTokens, totalTokens: instructionTokens + toolSchemaTokens,
    toolCount: surface.tools.length, toolNames: surface.tools.map((tool) => tool.name),
    instructionBytes: Buffer.byteLength(instructions), toolSchemaBytes: Buffer.byteLength(toolSchemas),
    instructionSha256: sha256(instructions), toolSchemaSha256: sha256(toolSchemas),
  };
}
