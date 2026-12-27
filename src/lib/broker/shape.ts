// Describes a broker response by its structure only, so the probe can print
// what a tool returns without printing balances, positions, or account numbers.

const SENSITIVE_KEY = /account|acct|number|token|secret|email|phone|address|ssn|tax_?id|name/i;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}([T ][\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;

/** Tool results arrive as JSON text; returns the parsed value, or the input if it isn't JSON. */
export function parsedOrRaw(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** The structure of a JSON value: object keys and value types, array lengths, no values. */
export function shapeOf(value: unknown, depth = 0): unknown {
  if (depth > 6) return "…";
  if (value === null) return "null";
  if (Array.isArray(value)) {
    return value.length === 0 ? "array(0)" : { [`array(${value.length}) of`]: shapeOf(value[0], depth + 1) };
  }
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shapeOf(v, depth + 1)]));
  }
  if (typeof value === "string") {
    if (ISO_DATE.test(value)) return "date-string";
    if (value !== "" && !Number.isNaN(Number(value))) return "numeric-string";
    return "string";
  }
  return typeof value;
}

/**
 * The yes/no values and single plain words in a response, like "tradable". Only for
 * an answer that's about a stock, not about you or your account.
 */
export function plainWords(value: unknown, path = "$"): string[] {
  if (Array.isArray(value)) return value.slice(0, 3).flatMap((x, i) => plainWords(x, `${path}[${i}]`));
  if (value && typeof value === "object") return Object.entries(value).flatMap(([k, v]) => (SENSITIVE_KEY.test(k) ? [] : plainWords(v, `${path}.${k}`)));
  return typeof value === "boolean" || (typeof value === "string" && /^[A-Za-z][A-Za-z_]{0,39}$/.test(value)) ? [`${path}: ${value}`] : [];
}

/** Tool arguments with sensitive values replaced, for printing. */
export function redactInput(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(input).map(([k, v]) => [k, SENSITIVE_KEY.test(k) ? "[redacted]" : v]),
  );
}

export interface DateSpan {
  path: string;
  count: number;
  first: string;
  last: string;
}

/**
 * Finds arrays of objects with a date field and reports how far back they go.
 * Dates aren't sensitive, and they answer "how much history is there?".
 */
export function dateSpans(value: unknown, path = "$"): DateSpan[] {
  const spans: DateSpan[] = [];
  if (Array.isArray(value)) {
    const first = value[0];
    if (first && typeof first === "object" && !Array.isArray(first)) {
      for (const [key, v] of Object.entries(first)) {
        if (typeof v !== "string" || !ISO_DATE.test(v)) continue;
        const dates = value
          .map((x) => (x as Record<string, unknown>)?.[key])
          .filter((d): d is string => typeof d === "string" && ISO_DATE.test(d))
          .sort();
        if (dates.length > 0) {
          spans.push({ path: `${path}[].${key}`, count: dates.length, first: dates[0], last: dates.at(-1)! });
        }
      }
    }
    value.slice(0, 3).forEach((x, i) => spans.push(...dateSpans(x, `${path}[${i}]`)));
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) spans.push(...dateSpans(v, `${path}.${k}`));
  } else if (typeof value === "string" && (value.startsWith("{") || value.startsWith("["))) {
    // MCP results often carry JSON inside a text block.
    try {
      spans.push(...dateSpans(JSON.parse(value), `${path}<json>`));
    } catch {
      // not JSON
    }
  }
  return spans;
}
