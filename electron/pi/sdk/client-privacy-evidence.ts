import { tokenPattern as aliases } from './gateway-egress-privacy'
const opaque = /^(?:metadata|tools|functions|toolchoice|responseformat|textformat|imageurl|inputaudio|file|filedata|encryptedcontent|signature|reasoning|reasoningcontent|reasoningdetails|thinking)$/
const privateBlock = /^(?:thinking|redacted_thinking|reasoning|image|image_url|input_image|audio|input_audio|video|input_video|file|input_file)$/
const rec = (x: unknown): Record<string, unknown> | undefined => x && typeof x === 'object' && !Array.isArray(x) ? x as Record<string, unknown> : undefined
const key = (x: string) => x.normalize('NFKC').toLowerCase().replace(/[_ -]/g, '')
const parseEvidence = (text: string): unknown => JSON.parse(text, (_key: string, value: unknown, ctx?: { source?: string }) =>
  typeof value === 'number' && ctx?.source ? ctx.source : value)
const MAX_INPUT = 2 * 1024 * 1024
const MAX_COMPACT_SIDE = 8192

// Only confirmed replacements, not a substring or prefix of the original request. Comparing
// both sides avoids treating an alias pasted by the user as proof of an actual replacement.
export function compactAuditInput(before: string, outbound: string, lookup: (alias: string) => string | undefined,
  omit: (alias: string, source: string) => boolean = () => false) {
  const inputBytes = Buffer.byteLength(before), outputBytes = Buffer.byteLength(outbound);
  const left: { source: string; value: string }[] = [], right: typeof left = [];
  const evidence: { alias: string; source: string }[] = [];
  let limited = false, nodes = 0, beforeCost = 2, afterCost = 2;
  const seen = new Set<string>();
  function leaf(a: unknown, b: string, source: string) {
    if (typeof a !== 'string' && typeof a !== 'number') return;
    const original = String(a);
    for (const m of b.matchAll(aliases)) {
      const alias = m[0], raw = lookup(alias), identity = `${source}:${alias}`;
      if (!raw || !original.includes(raw) || original.includes(alias) || seen.has(identity)) continue;
      seen.add(identity);
      if (omit(alias, source)) continue;
      const row = { source, value: raw }, projected = { source, value: alias };
      const cost = Buffer.byteLength(JSON.stringify(row)) + 1;
      const wire = Buffer.byteLength(JSON.stringify(projected)) + 1;
      if (left.length >= 24 || beforeCost + cost > MAX_COMPACT_SIDE || afterCost + wire > MAX_COMPACT_SIDE) {
        limited = true;
        continue;
      }
      beforeCost += cost;
      afterCost += wire;
      left.push(row);
      right.push(projected);
      evidence.push({ alias, source });
    }
  }
  function visit(a: unknown, b: unknown, source: string, depth = 0, embedded = 0) {
    if (a === b || limited) return;
    if (++nodes > 20_000 || depth > 40) { limited = true; return; }
    if (typeof b === 'string') {
      if (typeof a === 'string' && embedded < 4 && /^\s*[\[{]/.test(a) && /^\s*[\[{]/.test(b) && !b.startsWith('[[SEP_')) {
        try { const x = parseEvidence(a), y = parseEvidence(b); visit(x, y, source, depth + 1, embedded + 1); return; }
        catch { /* Markdown or malformed tool text is checked only for known aliases. */ }
      }
      leaf(a, b, source);
      return;
    }
    if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
      // Existing masking can join neighboring text blocks into one sensitive span.
      for (let i = 0; i < b.length && !limited; i++) {
        const x = rec(a[i]), y = rec(b[i]);
        if (x && y && typeof y.type === 'string' && ['text', 'input_text', 'output_text'].includes(y.type) && typeof x.text === 'string' && typeof y.text === 'string' && !/^\s*[\[{]/.test(x.text)) {
          let orig = x.text, sent = y.text, j = i + 1;
          for (; j < b.length; j++) {
            const u = rec(a[j]), v = rec(b[j]);
            if (!u || !v || v.type !== y.type || typeof u.text !== 'string' || typeof v.text !== 'string' || /^\s*[\[{]/.test(u.text)) break;
            orig += u.text; sent += v.text;
          }
          if (orig !== sent) leaf(orig, sent, source);
          i = j - 1;
        } else visit(a[i], b[i], source, depth + 1, embedded);
      }
      return;
    }
    const x = rec(a), y = rec(b);
    if (!x || !y || (!embedded && typeof y.type === 'string' && privateBlock.test(y.type))) return;
    const type = typeof y.type === 'string' ? y.type : '';
    const next = !embedded && ['function_call', 'tool_use'].includes(type) ? 'tool_call'
      : !embedded && ['function_call_output', 'tool_result'].includes(type) ? 'tool_result' : source;
    for (const k of Object.keys(y)) {
      if (limited) break;
      if ((!embedded && opaque.test(key(k))) || !Object.prototype.hasOwnProperty.call(x, k)) continue;
      visit(x[k], y[k], !embedded && ['tool_calls', 'function_call'].includes(k) ? 'tool_call' : next, depth + 1, embedded);
    }
  }
  if (before !== outbound && Math.max(inputBytes, outputBytes) <= MAX_INPUT) {
    try {
      const a = rec(parseEvidence(before)), b = rec(parseEvidence(outbound));
      if (!a || !b) limited = true;
      else for (const name of ['messages', 'input']) {
        const x = a[name], y = b[name];
        if (name === 'input' && typeof x === 'string') visit(x, y, 'user');
        else if (Array.isArray(x) && Array.isArray(y) && x.length === y.length) {
          let latestUser = y.length - 1;
          while (latestUser >= 0 && rec(y[latestUser])?.role !== 'user') latestUser--;
          for (let i = 0; i < y.length && !limited; i++) {
            const m = rec(y[i]);
            const source = m?.role === 'user' ? (i === latestUser ? 'user' : 'user_history') : m?.role === 'assistant' ? 'assistant_history'
              : m?.role === 'tool' || m?.role === 'function' || m?.type === 'function_call_output' ? 'tool_result'
              : m?.type === 'function_call' ? 'tool_call' : undefined;
            if (source) visit(x[i], y[i], source);
          }
        }
      }
    } catch { limited = true; }
  } else if (before !== outbound) limited = true;
  function side(rows: typeof left, bytes: number) {
    const body = rows.length ? JSON.stringify(rows) : '';
    return { bytes, retainedBytes: Buffer.byteLength(body), truncated: limited, body };
  }
  return { before: side(left, inputBytes), outbound: side(right, outputBytes), evidence };
}
