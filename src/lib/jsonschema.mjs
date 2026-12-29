// Walidator podzbioru JSON Schema (2020-12) — bez zależności, wystarczający dla schematów
// w `schemas/`: type, enum, const, required, properties, additionalProperties,
// patternProperties, items, prefixItems, minItems, maxItems, uniqueItems, minimum, maximum,
// minLength, pattern, format (date, date-time, uri, email), $ref (#/$defs/…), allOf,
// anyOf, oneOf, not. Słowa spoza podzbioru rzucają błąd — schemat nie może udawać, że
// coś sprawdza.

const SUPPORTED = new Set([
  '$schema', '$id', '$defs', '$ref', '$comment', 'title', 'description', 'examples', 'default',
  'type', 'enum', 'const', 'required', 'properties', 'additionalProperties', 'patternProperties',
  'items', 'prefixItems', 'minItems', 'maxItems', 'uniqueItems', 'minimum', 'maximum',
  'exclusiveMinimum', 'minLength', 'maxLength', 'pattern', 'format', 'allOf', 'anyOf', 'oneOf', 'not',
  'deprecated', 'readOnly',
]);

const FORMATS = {
  date: (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)),
  'date-time': (s) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(s),
  uri: (s) => { try { return Boolean(new URL(s)); } catch { return false; } },
  email: (s) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s),
};

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
}

const typeMatches = (want, v) => {
  const t = typeOf(v);
  return want === t || (want === 'number' && t === 'integer');
};

function resolveRef(root, ref) {
  if (!ref.startsWith('#/')) throw new Error(`Obsługiwane są tylko odwołania lokalne: ${ref}`);
  let node = root;
  for (const part of ref.slice(2).split('/')) {
    node = node?.[part.replaceAll('~1', '/').replaceAll('~0', '~')];
  }
  if (node === undefined) throw new Error(`Nieznane odwołanie w schemacie: ${ref}`);
  return node;
}

function check(schema, value, at, root, errors) {
  if (schema === true) return;
  if (schema === false) { errors.push(`${at}: wartość niedozwolona`); return; }
  for (const k of Object.keys(schema)) {
    if (!SUPPORTED.has(k)) throw new Error(`Schemat używa nieobsługiwanego słowa „${k}” (${at})`);
  }
  if (schema.$ref) check(resolveRef(root, schema.$ref), value, at, root, errors);
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeMatches(t, value))) {
      errors.push(`${at}: oczekiwano ${types.join(' | ')}, jest ${typeOf(value)}`);
      return;
    }
  }
  if (schema.enum && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {
    errors.push(`${at}: wartość spoza listy ${JSON.stringify(schema.enum)}`);
  }
  if ('const' in schema && JSON.stringify(schema.const) !== JSON.stringify(value)) {
    errors.push(`${at}: oczekiwano ${JSON.stringify(schema.const)}`);
  }
  const t = typeOf(value);
  if (t === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${at}: za krótki napis`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${at}: za długi napis`);
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) errors.push(`${at}: nie pasuje do wzorca ${schema.pattern}`);
    if (schema.format && FORMATS[schema.format] && !FORMATS[schema.format](value)) errors.push(`${at}: zły format ${schema.format}`);
  }
  if (t === 'integer' || t === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${at}: mniej niż ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${at}: więcej niż ${schema.maximum}`);
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) errors.push(`${at}: nie więcej niż ${schema.exclusiveMinimum}`);
  }
  if (t === 'array') {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${at}: za mało elementów`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${at}: za dużo elementów`);
    if (schema.uniqueItems && new Set(value.map((v) => JSON.stringify(v))).size !== value.length) errors.push(`${at}: powtórzone elementy`);
    const prefix = schema.prefixItems || [];
    value.forEach((item, i) => {
      if (i < prefix.length) check(prefix[i], item, `${at}[${i}]`, root, errors);
      else if (schema.items !== undefined) check(schema.items, item, `${at}[${i}]`, root, errors);
    });
  }
  if (t === 'object') {
    for (const r of schema.required || []) if (!(r in value)) errors.push(`${at}: brak pola „${r}”`);
    const props = schema.properties || {};
    const patterns = Object.entries(schema.patternProperties || {}).map(([p, s]) => [new RegExp(p, 'u'), s]);
    for (const [k, v] of Object.entries(value)) {
      let matched = false;
      if (k in props) { check(props[k], v, `${at}.${k}`, root, errors); matched = true; }
      for (const [re, s] of patterns) if (re.test(k)) { check(s, v, `${at}.${k}`, root, errors); matched = true; }
      if (!matched && schema.additionalProperties !== undefined) {
        if (schema.additionalProperties === false) errors.push(`${at}: nieznane pole „${k}”`);
        else check(schema.additionalProperties, v, `${at}.${k}`, root, errors);
      }
    }
  }
  for (const s of schema.allOf || []) check(s, value, at, root, errors);
  if (schema.anyOf && !schema.anyOf.some((s) => validate(s, value, root).length === 0)) {
    errors.push(`${at}: nie pasuje do żadnego wariantu (anyOf)`);
  }
  if (schema.oneOf && schema.oneOf.filter((s) => validate(s, value, root).length === 0).length !== 1) {
    errors.push(`${at}: musi pasować do dokładnie jednego wariantu (oneOf)`);
  }
  if (schema.not && validate(schema.not, value, root).length === 0) errors.push(`${at}: wartość niedozwolona (not)`);
}

/** Zwraca listę błędów (pusta = poprawne). */
export function validate(schema, value, root = schema) {
  const errors = [];
  check(schema, value, '$', root, errors);
  return errors;
}
