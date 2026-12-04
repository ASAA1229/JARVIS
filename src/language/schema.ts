/**
 * A small JSON-Schema-subset validator and type coercer (no dependencies).
 * Supported keywords: type (string or list), required, properties, additionalProperties (boolean),
 * enum, minimum, maximum, minLength, maxLength, minItems, maxItems, items.
 */
export type JsonSchema = {
  type?: string | string[];
  required?: string[];
  properties?: Record<string, JsonSchema>;
  additionalProperties?: boolean;
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  items?: JsonSchema;
};

const MAX_DEPTH = 24;

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function typeMatches(actual: string, wanted: string): boolean {
  return actual === wanted || (wanted === 'number' && actual === 'integer');
}

/** Returns human-readable problems (empty array means valid). */
export function validateJson(schema: JsonSchema, value: unknown, path = '$', depth = 0): string[] {
  const errors: string[] = [];
  if (depth > MAX_DEPTH) return [`${path}: nesting too deep`];
  const actual = typeOf(value);
  if (schema.type !== undefined) {
    const wanted = ([] as string[]).concat(schema.type);
    if (!wanted.some((w) => typeMatches(actual, w))) {
      errors.push(`${path}: expected ${wanted.join(' or ')}, got ${actual}`);
      return errors;
    }
  }
  if (schema.enum && !schema.enum.some((item) => JSON.stringify(item) === JSON.stringify(value))) {
    errors.push(`${path}: must be one of ${JSON.stringify(schema.enum)}`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path}: must be >= ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path}: must be <= ${schema.maximum}`);
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${path}: must have at least ${schema.minLength} characters`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${path}: must have at most ${schema.maxLength} characters`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${path}: must have at least ${schema.minItems} items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${path}: must have at most ${schema.maxItems} items`);
    if (schema.items) value.forEach((item, i) => errors.push(...validateJson(schema.items!, item, `${path}[${i}]`, depth + 1)));
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    for (const key of schema.required ?? []) if (!(key in record)) errors.push(`${path}.${key}: is required`);
    for (const [key, sub] of Object.entries(schema.properties ?? {})) {
      if (key in record) errors.push(...validateJson(sub, record[key], `${path}.${key}`, depth + 1));
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(record)) if (!(key in (schema.properties ?? {}))) errors.push(`${path}.${key}: is not an allowed property`);
    }
  }
  return errors;
}

function coerceScalar(value: unknown, wanted: string[]): unknown {
  const actual = typeOf(value);
  if (wanted.some((w) => typeMatches(actual, w))) return value;
  if (typeof value === 'string') {
    const text = value.trim();
    if (wanted.includes('integer') || wanted.includes('number')) {
      if (/^[-+]?\d+(\.\d+)?$/.test(text)) {
        const n = Number(text);
        if (wanted.includes('number') || Number.isInteger(n)) return n;
      }
    }
    if (wanted.includes('boolean')) {
      if (/^(true|yes|y|on)$/i.test(text)) return true;
      if (/^(false|no|n|off)$/i.test(text)) return false;
    }
    if (wanted.includes('null') && /^(null|none|nil)$/i.test(text)) return null;
  }
  if (typeof value === 'number' && wanted.includes('string')) return String(value);
  if (typeof value === 'boolean' && wanted.includes('string')) return String(value);
  if (typeof value === 'number' && wanted.includes('integer') && Math.abs(value - Math.round(value)) < 1e-9) return Math.round(value);
  if (typeof value === 'number' && wanted.includes('boolean') && (value === 0 || value === 1)) return value === 1;
  return value;
}

/** Best-effort conversion of values to the types the schema asks for. Never invents data. */
export function coerceToSchema(schema: JsonSchema, value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return value;
  const wanted = schema.type === undefined ? [] : ([] as string[]).concat(schema.type);
  let current = value;
  if (wanted.includes('array') && !Array.isArray(current) && current !== null && current !== undefined && !wanted.some((w) => typeMatches(typeOf(current), w))) current = [current];
  if (Array.isArray(current) && schema.items) return current.map((item) => coerceToSchema(schema.items!, item, depth + 1));
  if (current && typeof current === 'object' && !Array.isArray(current)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(current as Record<string, unknown>)) {
      const sub = schema.properties?.[key];
      out[key] = sub ? coerceToSchema(sub, item, depth + 1) : item;
    }
    return out;
  }
  if (wanted.length && !Array.isArray(current)) current = coerceScalar(current, wanted);
  if (schema.enum && typeof current === 'string') {
    const match = schema.enum.find((option) => typeof option === 'string' && option.toLowerCase() === (current as string).trim().toLowerCase());
    if (match !== undefined) return match;
  }
  return current;
}

/** Schema-less coercion: numeric and boolean-looking strings become numbers and booleans. */
export function coerceLoose(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return value;
  if (Array.isArray(value)) return value.map((item) => coerceLoose(item, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, coerceLoose(v, depth + 1)]));
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (/^-?(0|[1-9]\d{0,14})(\.\d+)?$/.test(text)) return Number(text);
    if (/^true$/i.test(text)) return true;
    if (/^false$/i.test(text)) return false;
  }
  return value;
}
