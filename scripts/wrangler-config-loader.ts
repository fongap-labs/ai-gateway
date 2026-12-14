function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function removeJsonComments(source, label) {
  let output = '';
  let isInString = false;
  let isEscaped = false;

  for (let index = 0; index < source.length; index++) {
    const current = source[index];
    const next = source[index + 1];

    if (isInString) {
      output += current;
      if (isEscaped) isEscaped = false;
      else if (current === '\\') isEscaped = true;
      else if (current === '"') isInString = false;
      continue;
    }

    if (current === '"') {
      isInString = true;
      output += current;
    } else if (current === '/' && next === '/') {
      index += 2;
      while (index < source.length && source[index] !== '\n' && source[index] !== '\r') index++;
      if (index < source.length) output += source[index];
    } else if (current === '/' && next === '*') {
      index += 2;
      let isClosed = false;
      while (index < source.length) {
        if (source[index] === '*' && source[index + 1] === '/') {
          index++;
          isClosed = true;
          break;
        }
        if (source[index] === '\n' || source[index] === '\r') output += source[index];
        index++;
      }
      if (!isClosed) throw new Error(`${label} contains an unterminated block comment.`);
    } else {
      output += current;
    }
  }

  if (isInString) throw new Error(`${label} contains an unterminated string.`);
  return output;
}

function removeTrailingCommas(source) {
  let output = '';
  let isInString = false;
  let isEscaped = false;

  for (let index = 0; index < source.length; index++) {
    const current = source[index];
    if (isInString) {
      output += current;
      if (isEscaped) isEscaped = false;
      else if (current === '\\') isEscaped = true;
      else if (current === '"') isInString = false;
      continue;
    }
    if (current === '"') {
      isInString = true;
      output += current;
    } else if (current === ',') {
      let next = index + 1;
      while (next < source.length && /\s/.test(source[next])) next++;
      if (source[next] !== '}' && source[next] !== ']') output += current;
    } else {
      output += current;
    }
  }
  return output;
}

export function parseWranglerJsonc(source, label = 'Wrangler configuration') {
  let parsed;
  try {
    parsed = JSON.parse(removeTrailingCommas(removeJsonComments(source, label)));
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(`${label} must contain a valid JSONC object.`);
    throw error;
  }
  if (!isRecord(parsed)) throw new Error(`${label} must contain a JSON object.`);
  return parsed;
}

const FIXED_FIELDS = ['name', 'main', 'compatibility_date', 'compatibility_flags', 'workers_dev', 'triggers', 'services', 'rules'];
const OPERATOR_FIELDS = new Set([
  'account_id',
  'vars',
  'kv_namespaces',
  'd1_databases',
  'analytics_engine_datasets',
  'route',
  'routes',
  'custom_domains',
  'observability',
  'keep_vars',
]);

export function mergeOperatorWranglerConfig(base, operator) {
  if (!isRecord(base) || !isRecord(operator)) throw new Error('Wrangler configurations must be JSON objects.');

  for (const field of Object.keys(operator)) {
    if (FIXED_FIELDS.includes(field)) {
      if (JSON.stringify(operator[field]) !== JSON.stringify(base[field])) {
        throw new Error(`Operator config cannot change the default Worker field "${field}".`);
      }
    } else if (!OPERATOR_FIELDS.has(field)) {
      throw new Error(`Operator config contains unsupported field "${field}".`);
    }
  }

  if (Object.hasOwn(operator, 'route') && Object.hasOwn(operator, 'routes')) {
    throw new Error('Operator config cannot define both "route" and "routes".');
  }
  if (Object.hasOwn(operator, 'vars') && !isRecord(operator.vars)) {
    throw new Error('Operator config "vars" must be an object.');
  }
  if (Object.hasOwn(operator, 'observability') && !isRecord(operator.observability)) {
    throw new Error('Operator config "observability" must be an object.');
  }
  if (Object.hasOwn(operator, 'keep_vars') && typeof operator.keep_vars !== 'boolean') {
    throw new Error('Operator config "keep_vars" must be a boolean.');
  }

  return {
    ...base,
    ...operator,
    ...(operator.vars ? { vars: { ...(base.vars || {}), ...operator.vars } } : {}),
    ...(operator.observability ? { observability: { ...(base.observability || {}), ...operator.observability } } : {}),
  };
}
