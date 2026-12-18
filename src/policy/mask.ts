const MASK = "***";

/** Deep-replace every occurrence of each secret (length >= 4) inside strings with `***`. */
export function maskSecrets(value: unknown, secrets: string[]): unknown {
  // Longest first so a secret that contains another is masked whole.
  const list = [...new Set(secrets.filter((s) => typeof s === "string" && s.length >= 4))].sort((a, b) => b.length - a.length);
  if (list.length === 0) return value;
  const seen = new WeakMap<object, unknown>();
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      let s = v;
      for (const secret of list) s = s.split(secret).join(MASK);
      return s;
    }
    if (v === null || typeof v !== "object") return v;
    if (seen.has(v)) return seen.get(v);
    if (Array.isArray(v)) {
      const arr: unknown[] = [];
      seen.set(v, arr);
      for (const item of v) arr.push(walk(item));
      return arr;
    }
    const obj: Record<string, unknown> = {};
    seen.set(v, obj);
    for (const [k, item] of Object.entries(v)) obj[k] = walk(item);
    return obj;
  };
  return walk(value);
}
