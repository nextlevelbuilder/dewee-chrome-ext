/**
 * A small JSON Schema (2020-12) checker for the Gateway's frozen relay schema. It covers the
 * keywords that schema uses (type, properties, required, additionalProperties, enum, const,
 * pattern, length and number bounds, items, $ref into $defs, allOf, anyOf, oneOf, not,
 * if/then/else, uniqueItems) and returns the paths that fail. `format` is not checked.
 */
export interface SchemaObject {
  $ref?: string;
  $defs?: Record<string, Schema>;
  type?: string | string[];
  const?: unknown;
  enum?: unknown[];
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  items?: Schema;
  required?: string[];
  properties?: Record<string, Schema>;
  additionalProperties?: Schema;
  allOf?: Schema[];
  anyOf?: Schema[];
  oneOf?: Schema[];
  not?: Schema;
  if?: Schema;
  then?: Schema;
  else?: Schema;
}
export type Schema = SchemaObject | boolean;

const typeOf = (value: unknown): string =>
  value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value === 'number' ? (Number.isInteger(value) ? 'integer' : 'number') : typeof value;

export function schemaErrors(root: SchemaObject, schema: Schema, value: unknown, path = '$'): string[] {
  if (schema === true) return [];
  if (schema === false) return [`${path}: not allowed`];
  const s = schema;
  if (typeof s.$ref === 'string') {
    const name = s.$ref.replace('#/$defs/', '');
    const target = root.$defs?.[name];
    if (target === undefined) return [`${path}: unknown $ref ${s.$ref}`];
    const rest = { ...s };
    delete rest.$ref;
    return [...schemaErrors(root, target, value, path), ...schemaErrors(root, rest, value, path)];
  }
  const errors: string[] = [];
  const check = (sub: Schema, at = path) => schemaErrors(root, sub, value, at);
  const valid = (sub: Schema) => check(sub).length === 0;
  const kind = typeOf(value);
  if (s.type !== undefined) {
    const types = Array.isArray(s.type) ? s.type : [s.type];
    if (!types.some((type) => type === kind || (type === 'number' && kind === 'integer'))) return [`${path}: expected ${types.join('|')}, got ${kind}`];
  }
  if (s.const !== undefined && JSON.stringify(s.const) !== JSON.stringify(value)) errors.push(`${path}: expected ${JSON.stringify(s.const)}`);
  if (Array.isArray(s.enum) && !s.enum.some((item) => JSON.stringify(item) === JSON.stringify(value))) errors.push(`${path}: ${JSON.stringify(value)} not in enum`);
  if (kind === 'string') {
    const text = value as string;
    if (s.minLength !== undefined && [...text].length < s.minLength) errors.push(`${path}: too short`);
    if (s.maxLength !== undefined && [...text].length > s.maxLength) errors.push(`${path}: too long`);
    if (s.pattern !== undefined && !new RegExp(s.pattern, 'u').test(text)) errors.push(`${path}: does not match ${s.pattern}`);
  }
  if (kind === 'integer' || kind === 'number') {
    const n = value as number;
    if (s.minimum !== undefined && n < s.minimum) errors.push(`${path}: below ${s.minimum}`);
    if (s.maximum !== undefined && n > s.maximum) errors.push(`${path}: above ${s.maximum}`);
  }
  if (kind === 'array') {
    const items = value as unknown[];
    if (s.minItems !== undefined && items.length < s.minItems) errors.push(`${path}: too few items`);
    if (s.maxItems !== undefined && items.length > s.maxItems) errors.push(`${path}: too many items`);
    if (s.uniqueItems && new Set(items.map((item) => JSON.stringify(item))).size !== items.length) errors.push(`${path}: items not unique`);
    const itemSchema = s.items;
    if (itemSchema !== undefined) items.forEach((item, index) => errors.push(...schemaErrors(root, itemSchema, item, `${path}[${index}]`)));
  }
  if (kind === 'object') {
    const object = value as Record<string, unknown>;
    for (const key of s.required ?? []) if (!(key in object)) errors.push(`${path}: missing ${key}`);
    const props = s.properties ?? {};
    for (const [key, item] of Object.entries(object)) {
      if (key in props) errors.push(...schemaErrors(root, props[key]!, item, `${path}.${key}`));
      else if (s.additionalProperties === false) errors.push(`${path}: unexpected ${key}`);
      else if (s.additionalProperties !== undefined && s.additionalProperties !== true) errors.push(...schemaErrors(root, s.additionalProperties, item, `${path}.${key}`));
    }
  }
  for (const sub of s.allOf ?? []) errors.push(...check(sub));
  if (Array.isArray(s.anyOf) && !s.anyOf.some(valid)) errors.push(`${path}: matches none of anyOf`);
  if (Array.isArray(s.oneOf) && s.oneOf.filter(valid).length !== 1) errors.push(`${path}: does not match exactly one of oneOf`);
  if (s.not !== undefined && valid(s.not)) errors.push(`${path}: matches a forbidden shape`);
  if (s.if !== undefined) {
    if (valid(s.if)) {
      if (s.then !== undefined) errors.push(...check(s.then));
    } else if (s.else !== undefined) errors.push(...check(s.else));
  }
  return errors;
}
