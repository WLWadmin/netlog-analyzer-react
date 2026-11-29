import { readRequestNetError } from '../parsers/netlog/requestNetError';

export function extractTopLevelNumericField(json: string, fieldName: string): number | undefined {
  return extractTopLevelNumberLikeField(json, fieldName, false);
}

export function extractTopLevelNumberLikeField(json: string, fieldName: string, allowQuoted = true): number | undefined {
  let depth = 0;
  let inString = false;
  let escape = false;
  let readingKey = false;
  let keyBuffer = '';
  let expectingColonForKey: string | null = null;
  let expectingNumberForKey: string | null = null;

  for (let i = 0; i < json.length; i++) {
    const ch = json[i];

    if (readingKey) {
      if (escape) {
        keyBuffer += ch;
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        readingKey = false;
        if (depth === 1 && keyBuffer === fieldName) {
          expectingColonForKey = keyBuffer;
        }
        keyBuffer = '';
      } else {
        keyBuffer += ch;
      }
      continue;
    }

    if (inString) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }

    if (expectingColonForKey) {
      if (/\s/.test(ch)) continue;
      if (ch === ':') {
        expectingNumberForKey = expectingColonForKey;
      }
      expectingColonForKey = null;
      continue;
    }

    if (expectingNumberForKey) {
      if (/\s/.test(ch)) continue;
      if (allowQuoted && ch === '"') {
        const match = json.slice(i + 1).match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?"(?=\s*[,}])/);
        return match ? Number(match[0].slice(0, -1)) : undefined;
      }
      const match = json.slice(i).match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?(?=\s*[,}])/);
      return match ? Number(match[0]) : undefined;
    }

    if (ch === '"') {
      inString = true;
      if (depth === 1) {
        readingKey = true;
        inString = false;
        keyBuffer = '';
      }
      continue;
    }
    if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') depth--;
  }
  return undefined;
}

export function extractSourceTypeId(json: string): number | undefined {
  return extractSourceField(json, 'type');
}

export function extractSourceId(json: string): number | undefined {
  return extractSourceField(json, 'id');
}

function extractSourceField(json: string, key: string): number | undefined {
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = 0; i < json.length; i += 1) {
    const ch = json[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"' && depth === 1) {
      const match = json.slice(i).match(/^"source"\s*:\s*(\{[^{}]*\})/);
      if (match) return extractTopLevelNumericField(match[1], key);
    }
    if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') depth -= 1;
  }
  return undefined;
}

// Only shallow, syntactically validated records may bypass JSON.parse. Nested
// params and escaped/duplicate keys fall back to the ordinary validated path.
const jsonString = '"(?:[^"\\\\\\x00-\\x1f]|\\\\(?:["\\\\/bfnrt]|u[0-9a-fA-F]{4}))*"';
const jsonNumber = '-?(?:0|[1-9]\\d*)(?:\\.\\d+)?(?:[eE][+-]?\\d+)?';
const scalar = `(?:${jsonString}|${jsonNumber}|true|false|null)`;
const key = '"[^"\\\\\\x00-\\x1f]*"';
const flatObject = `\\{\\s*(?:${key}\\s*:\\s*${scalar}(?:\\s*,\\s*${key}\\s*:\\s*${scalar})*)?\\s*\\}`;
const shallowValue = `(?:${scalar}|${flatObject})`;
const shallowEvent = new RegExp(`^\\{\\s*${key}\\s*:\\s*${shallowValue}(?:\\s*,\\s*${key}\\s*:\\s*${shallowValue})*\\s*\\}$`);

export function canSafelyProbeNetlogEvent(json: string): boolean {
  if (!shallowEvent.test(json)) return false;
  // Reject duplicate field names even across objects; fallback costs little and
  // prevents a prefix probe disagreeing with JSON's last-key-wins semantics.
  const keys = Array.from(json.matchAll(/"([^"\\]*)"\s*:/g), match => match[1]);
  for (const critical of ['time', 'source', 'phase', 'params']) {
    if (keys.filter(value => value === critical).length > 1) return false;
  }
  if (keys.filter(value => value === 'id').length > 1 || keys.filter(value => value === 'type').length !== 2) return false;
  const validId = (value: number | undefined) => value !== undefined && Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff;
  const time = extractTopLevelNumberLikeField(json, 'time');
  const phase = extractTopLevelNumericField(json, 'phase');
  const params = json.match(/"params"\s*:\s*(\S)/);
  const netError = json.match(/"net_error"\s*:\s*([^,}]+)/);
  if (netError && readRequestNetError(netError[1].trim().replace(/^"|"$/g, '')) === undefined) return false;
  return validId(extractTopLevelNumericField(json, 'type'))
    && validId(extractSourceId(json)) && validId(extractSourceTypeId(json))
    && time !== undefined && Number.isFinite(time) && time >= 0
    && (phase === undefined ? !keys.includes('phase') : [0, 1, 2].includes(phase))
    && (!params || params[1] === '{');
}

export function hasNetlogErrorMarker(json: string): boolean {
  return Array.from(json.matchAll(/"(?:net_error|error_code)"\s*:\s*([^,}]+)/g))
    .some(match => !['0', '"0"'].includes(match[1].trim()));
}

export function hasNetlogSourceDependencyMarker(json: string): boolean {
  return /"source(?:_dependencies|_dependency|Dependencies|Dependency)"\s*:|"dependencies"\s*:/.test(json);
}
