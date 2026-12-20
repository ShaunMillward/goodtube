// A small expect() over node:assert, so the tests run on Node's built-in runner with no extra packages.
import assert from "node:assert/strict";

// SQLite rows have a null prototype; compare plain JSON shapes instead.
const plain = x => (x === undefined ? x : JSON.parse(JSON.stringify(x)));
function matches(actual, pattern) {
  if (pattern === null || typeof pattern !== "object") return actual === pattern;
  if (actual === null || typeof actual !== "object") return false;
  if (Array.isArray(pattern)) return Array.isArray(actual) && actual.length === pattern.length && pattern.every((p, i) => matches(actual[i], p));
  return Object.keys(pattern).every(k => matches(actual[k], pattern[k]));
}

export function expect(actual) {
  return {
    toBe: v => assert.strictEqual(actual, v),
    toEqual: v => assert.deepStrictEqual(plain(actual), plain(v)),
    toBeNull: () => assert.strictEqual(actual, null),
    toContain: v => assert.ok(actual.includes(v), `expected to contain ${v}`),
    toMatchObject: v => assert.ok(matches(plain(actual), v), `expected ${JSON.stringify(actual)} to match ${JSON.stringify(v)}`),
    not: { toContain: v => assert.ok(!actual.includes(v), `expected not to contain ${v}`) },
  };
}

// Replace a global (fetch) for one test; restoreGlobals() in afterEach puts it back.
const saved = new Map();
export function stubGlobal(name, value) {
  if (!saved.has(name)) saved.set(name, globalThis[name]);
  globalThis[name] = value;
}
export function restoreGlobals() {
  for (const [k, v] of saved) globalThis[k] = v;
  saved.clear();
}

// it.each replacement: eachCase(it, rows, title, fn)
export const eachCase = (it, rows, title, fn) => rows.forEach(r => {
  const args = Array.isArray(r) ? r : [r];
  it(title.replace("%s", String(args[0])), () => fn(...args));
});
