import type { prepareGatewayPrivacyBody } from './gateway-egress-privacy';

export type PrivacyRestore = Pick<
  ReturnType<typeof prepareGatewayPrivacyBody>,
  'tokenPrefix' | 'restoreText' | 'restoreField' | 'dispose' | 'restoration' | 'mode'
>;
type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : undefined;
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const textField = (o: Obj | undefined, k: string, fn: (text: string) => string) => {
  if (o && typeof o[k] === 'string') o[k] = fn(o[k] as string);
};

// Maximum characters buffered for a single JSON string value before it is passed through
// unmodified. Placeholders are short ASCII tokens (~50 chars), so a bounded buffer only needs
// to stop abnormal values (a looping model, a huge base64 blob) from growing without limit;
// ordinary tool payloads legitimately reach thousands of characters (documents, SQL, scripts,
// e-mail bodies). 1 MiB is roughly 10x the longest realistic model output, comfortably above
// every normal argument and far below the 4 MiB restore allowance / 8 MiB SSE frame limit.
const MAX_VALUE_BUFFER = 1 << 20;

// Process only actual JSON string values, never keys, tool names, IDs or opaque argument strings.
// JSON lexical scanning also avoids reserializing unrelated integer identifiers.
function argumentDecoder(scope: PrivacyRestore) {
  let inside = false,
    escaped = false,
    buffer = '',
    key = '',
    candidate = '',
    waiting = false,
    value = false,
    passthrough = false;
  return {
    read(fragment: string) {
      let out = '';
      for (const c of fragment) {
        if (!inside) {
          if (c === '"') {
            inside = true;
            escaped = false;
            value = waiting;
            waiting = false;
            buffer = '"';
            passthrough = false;
            if (!value) out += c;
          } else {
            out += c;
            if (c === ':') {
              key = candidate;
              waiting = Boolean(key);
              candidate = '';
            } else if (!/\s/.test(c)) {
              waiting = false;
              candidate = '';
            }
          }
          continue;
        }
        if (!value || passthrough) out += c;
        if (!passthrough) buffer += c;
        if (buffer.length > MAX_VALUE_BUFFER) {
          if (value) {
            out += buffer;
            scope.restoration.limited++;
          }
          passthrough = true;
          buffer = '';
        }
        if (escaped) {
          escaped = false;
          continue;
        }
        if (c === '\\') {
          escaped = true;
          continue;
        }
        if (c !== '"') continue;
        inside = false;
        candidate = '';
        if (!passthrough) {
          try {
            const s: string = JSON.parse(buffer);
            if (value) {
              const raw = scope.restoreField(key, s);
              out += raw === s ? buffer : JSON.stringify(raw);
            } else if (s.length <= 96) candidate = s;
          } catch {
            if (value) out += buffer;
          }
        }
        buffer = '';
      }
      return out;
    },
    tail() {
      const t = inside && value ? buffer : '';
      buffer = '';
      return t;
    },
  };
}
function argumentsText(scope: PrivacyRestore, raw: string) {
  if (!/[\[［\\]/.test(raw)) return raw;
  const decoder = argumentDecoder(scope);
  return decoder.read(raw) + decoder.tail();
}
function restoreInput(scope: PrivacyRestore, value: unknown, depth = 0, key = ''): void {
  if (depth > 48) return;
  if (Array.isArray(value)) {
    for (const [index, entry] of value.entries()) {
      if (typeof entry === 'string') value[index] = scope.restoreField(key, entry);
      else restoreInput(scope, entry, depth + 1, key);
    }
    return;
  }
  const data = obj(value);
  if (!data) return;
  for (const [k, v] of Object.entries(data)) {
    if (typeof v === 'string') data[k] = scope.restoreField(k, v);
    else restoreInput(scope, v, depth + 1, k);
  }
}
function restorePart(scope: PrivacyRestore, part: unknown, keepPrivacyAliases: boolean) {
  const p = obj(part);
  if (!p) return;
  if (!keepPrivacyAliases && (p.type === 'text' || p.type === 'output_text')) textField(p, 'text', scope.restoreText);
  if (p.type === 'tool_use') {
    restoreInput(scope, p.input);
  }
  if (p.type === 'function_call') textField(p, 'arguments', (s) => argumentsText(scope, s));
  if (p.type === 'message' && p.role === 'assistant')
    for (const child of list(p.content)) restorePart(scope, child, keepPrivacyAliases);
}
// Called on an already validated, successful completion immediately before client delivery.
export function restoreGatewayCompletion(scope: PrivacyRestore | undefined, value: unknown, keepPrivacyAliases = false) {
  const body = obj(value);
  if (!scope || !body || body.error) return value;
  for (const c of list(body.choices)) {
    const msg = obj(obj(c)?.message);
    if (msg?.role !== 'assistant') continue;
    if (!keepPrivacyAliases) textField(msg, 'content', scope.restoreText);
    for (const part of list(msg.content)) restorePart(scope, part, keepPrivacyAliases);
    for (const call of list(msg.tool_calls)) {
      const fn = obj(obj(call)?.function);
      textField(fn, 'arguments', (s) => argumentsText(scope, s));
    }
    textField(obj(msg.function_call), 'arguments', (s) => argumentsText(scope, s));
  }
  for (const part of list(body.output)) restorePart(scope, part, keepPrivacyAliases);
  if (body.role === 'assistant') for (const part of list(body.content)) restorePart(scope, part, keepPrivacyAliases);
  if (!keepPrivacyAliases) textField(body, 'output_text', scope.restoreText);
  return value;
}

// Each lane holds at most one possible token suffix or one bounded JSON string, never a whole response.
export function createPrivacyFrameRestorer(scope: PrivacyRestore, keepPrivacyAliases = false) {
  type Lane = { tail: string; json?: ReturnType<typeof argumentDecoder>; emit: (s: string) => Obj; event: string };
  const lanes = new Map<string, Lane>();
  const itemSlots = new Map<string, number>(),
    slotItems = new Map<number, string>();
  // Match the same presentation variants, including an escaped Markdown underscore.
  function incompleteTail(text: string) {
    const end = text.slice(-96);
    const start = Math.max(
      end.lastIndexOf('[['),
      end.lastIndexOf('［［'),
      end.lastIndexOf('[［'),
      end.lastIndexOf('［['),
    );
    if (start >= 0) {
      const tail = end.slice(start);
      const compact = tail.normalize('NFKC').replace(/\\_/g, '_').replace(/[ \t]/g, '').toUpperCase();
      if (
        !/[\n\r]/.test(tail) &&
        (scope.tokenPrefix.startsWith(compact) || /^\[\[SEP(?:\\|_[A-Z0-9_]*\\?\]?)?$/.test(compact))
      )
        return tail;
    }
    return /[\[［]$/.test(text) ? text.slice(-1) : '';
  }
  function drain(match: (id: string) => boolean = () => true) {
    const frames: Buffer[] = [];
    for (const [id, lane] of lanes) {
      if (!match(id)) continue;
      const tail = lane.json ? lane.json.tail() : lane.tail;
      if (/\[\[SEP/i.test(tail.normalize('NFKC').replace(/[ \t]/g, ''))) scope.restoration.incomplete++;
      if (tail)
        frames.push(
          Buffer.from(
            (lane.event ? `event: ${lane.event}\n` : '') + `data: ${JSON.stringify(lane.emit(tail))}\n\n`,
          ),
        );
      lanes.delete(id);
    }
    return frames;
  }
  function frame(raw: Buffer): Buffer[] {
    const lines = raw.toString('utf8').split(/\r\n|\n|\r/);
    const event =
      lines
        .find((l) => l.startsWith('event:'))
        ?.slice(6)
        .trim() ?? '';
    const data = lines
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).replace(/^ /, ''))
      .join('\n');
    if (data.trim() === '[DONE]') return [...drain(), raw];
    if (!data) return [raw];
    let payload: Obj | undefined;
    try {
      payload = obj(JSON.parse(data));
    } catch {
      return [raw];
    }
    if (!payload) return [raw];
    const type = typeof payload.type === 'string' ? payload.type : event;
    if (
      payload.error ||
      obj(payload.response)?.error ||
      obj(payload.response)?.status === 'failed' ||
      /error|failed|cancel/.test(type + ' ' + event)
    )
      return [raw];
    const before: Buffer[] = [];
    if (
      !lanes.size &&
      !/[\[［]/.test(data) &&
      !data.includes('\\') &&
      !data.includes('arguments') &&
      !data.includes('partial_json') &&
      !data.includes('name') &&
      type !== 'content_block_stop'
    )
      return [raw];
    const original = JSON.stringify(payload);
    function delta(o: Obj | undefined, field: string, id: string, emit: (s: string) => Obj, tool = false) {
      if ((!tool && keepPrivacyAliases) || !o || typeof o[field] !== 'string') return;
      const s = o[field] as string;
      let lane = lanes.get(id);
      if (!lane) {
        if (lanes.size >= 256) {
          scope.restoration.limited++;
          return;
        }
        if (tool && !s) return;
        lane = {
          tail: '',
          emit,
          event,
          json: tool ? argumentDecoder(scope) : undefined,
        };
        lanes.set(id, lane);
      }
      if (lane.json) {
        o[field] = lane.json.read(s);
        return;
      }
      const t = lane.tail + s;
      lane.tail = '';
      lane.tail = incompleteTail(t);
      o[field] = scope.restoreText(t.slice(0, t.length - lane.tail.length));
    }
    for (const [i, choice] of list(payload.choices).entries()) {
      const ch = obj(choice);
      if (!ch) continue;
      const index = Number.isSafeInteger(ch.index) ? ch.index : i;
      const id = `chat:${index}:`,
        d = obj(ch.delta);
      const chunk = (delta: Obj) => ({ choices: [{ index, delta, finish_reason: null }] });
      delta(d, 'content', id + 'text', (s) => chunk({ content: s }));
      for (const [j, call] of list(d?.tool_calls).entries()) {
        const part = obj(call);
        const n = Number.isSafeInteger(part?.index) ? part?.index : j;
        delta(
          obj(part?.function),
          'arguments',
          id + `call:${n}`,
          (s) => chunk({ tool_calls: [{ index: n, function: { arguments: s } }] }),
          true,
        );
      }
      delta(
        obj(d?.function_call),
        'arguments',
        id + 'legacy',
        (s) => chunk({ function_call: { arguments: s } }),
        true,
      );
      if (ch.finish_reason != null) before.push(...drain((k) => k.startsWith(id)));
    }
    const index = Number.isSafeInteger(payload.index) ? payload.index : 0;
    if (type === 'content_block_start') {
      restorePart(scope, payload.content_block, keepPrivacyAliases);
    }
    if (type === 'content_block_delta') {
      const d = obj(payload.delta);
      if (d?.type === 'text_delta')
        delta(d, 'text', `claude:${index}:text`, (s) => ({ type, index, delta: { type: 'text_delta', text: s } }));
      if (d?.type === 'input_json_delta')
        delta(
          d,
          'partial_json',
          `claude:${index}:json`,
          (s) => ({ type, index, delta: { type: 'input_json_delta', partial_json: s } }),
          true,
        );
    }
    if (type === 'content_block_stop') before.push(...drain((k) => k.startsWith(`claude:${index}:`)));
    const { item_id, output_index, content_index } = payload;
    // Responses can omit item_id on later deltas. Bind an item to its output slot once; never combine distinct IDs.
    const segment = Number.isSafeInteger(content_index) ? content_index : 0;
    const output = Number.isSafeInteger(output_index) ? Number(output_index) : undefined;
    const itemRef = item_id ?? obj(payload.item)?.id;
    const item = typeof itemRef === 'string' && itemRef.length <= 256 ? itemRef : undefined;
    if (item && output !== undefined && itemSlots.size < 256) {
      const prev = slotItems.get(output);
      if (prev && prev !== item) {
        before.push(...drain((k) => k.startsWith(`responses:slot:${output}:`)));
        itemSlots.delete(prev);
      }
      itemSlots.set(item, output);
      slotItems.set(output, item);
    }
    const slot = output ?? (item ? itemSlots.get(item) : undefined);
    const laneName = slot !== undefined ? `slot:${slot}` : item ? `item:${JSON.stringify(item)}` : 'slot:0';
    const key = `responses:${laneName}:${segment}:`;
    if (type === 'response.output_text.delta' || type === 'response.function_call_arguments.delta') {
      const tool = type === 'response.function_call_arguments.delta';
      delta(
        payload,
        'delta',
        key + (tool ? 'json' : 'text'),
        (s) => ({ type, item_id, output_index, content_index, delta: s }),
        tool,
      );
    }
    if (type === 'response.output_text.done' || type === 'response.function_call_arguments.done') {
      before.push(...drain((k) => k.startsWith(key)));
      if (type === 'response.function_call_arguments.done') textField(payload, 'arguments', (s) => argumentsText(scope, s));
      else if (!keepPrivacyAliases) textField(payload, 'text', scope.restoreText);
    }
    if (type === 'response.output_item.done' || type === 'response.output_item.added')
      restorePart(scope, payload.item, keepPrivacyAliases);
    if (type === 'response.content_part.done' || type === 'response.content_part.added')
      restorePart(scope, payload.part, keepPrivacyAliases);
    if (['response.completed', 'response.incomplete', 'response.done', 'message_stop'].includes(type)) {
      before.push(...drain());
      restoreGatewayCompletion(scope, payload.response, keepPrivacyAliases);
    }
    const changed = JSON.stringify(payload);
    if (changed === original) return [...before, raw];
    const ending =
      raw.toString('utf8').match(/\r\n\r\n$|\n\n$|\r\r$/)?.[0] ??
      (raw.at(-1) === 10 ? '\n' : raw.at(-1) === 13 ? '\r' : '');
    const meta = lines.filter((l) => l && !l.startsWith('data:'));
    return [...before, Buffer.from([...meta, 'data: ' + changed].join('\n') + ending)];
  }
  return { frame, finish: () => drain() };
}
