// Figma Local Bridge CLI — read Figma live from the terminal or an AI agent, via the plugin. No REST quota.
//
// Usage:
//   bun bridge/cli.ts info
//   bun bridge/cli.ts dump   --node 104:5121 [--out hall] [--depth 6]
//   bun bridge/cli.ts find   --name Header [--type FRAME] [--text "Sign in"] [--all-pages]
//   bun bridge/cli.ts sel    [--depth 3]
//   bun bridge/cli.ts export --node 104:5528 --out out/raw/card.png [--scale 2] [--format PNG|SVG]
//   bun bridge/cli.ts batch  --manifest batch.json
//
// dump writes a flat node list (REST-dump compatible) to out/figma/<label>.json.
//
// batch manifest format: [{ "nodeId": "104:5528", "out": "out/raw/a.png", "scale": 2 }, ...]
//
// Editing (edit / set / text / delete) only previews by default. Add --apply to change the file.

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { basename, dirname, join, relative, resolve } from 'path';
import { decodePng, diffImages, encodePng, pngSize } from './png';

const ROOT = resolve(import.meta.dir, '..');
const PORT = Number(process.env.FIGMA_BRIDGE_PORT || 3056);

// ---------- Arguments ----------
const argv = process.argv.slice(2);
const cmd = argv[0];
const flags: Record<string, string | boolean> = {};
for (let i = 1; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--')) {
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) { flags[key] = next; i++; } else flags[key] = true;
  }
}
const S = (k: string) => (typeof flags[k] === 'string' ? (flags[k] as string) : undefined);
const N = (k: string) => (S(k) !== undefined ? Number(S(k)) : undefined);
const B = (k: string) => (flags[k] === true || flags[k] === 'true' ? true : undefined);

/** Export result notes: what the plugin changed temporarily to render the node. */
const notes = (r: any) =>
  (r.forcedVisible ? ', temporarily unhidden' : '') + (r.forcedOpaque ? ', at full opacity' : '') + (r.unclipped ? ', unclipped' : '')
  + (r.base ? `, base (tracks removed from ${r.stripped ?? 0} layer(s))` : '');

const USAGE = `Usage:
  bun bridge/cli.ts info
  bun bridge/cli.ts dump   --node <id> [--out <label>] [--depth <n>]
  bun bridge/cli.ts find   --name <s> [--type <T>] [--text <s>] [--all-pages] [--limit <n>]
                         [--regex] [--in <id>] [--visible]   (regex: name/text are case-insensitive regexes)
  bun bridge/cli.ts fonts  [--node <id>] [--out <label>]       fonts in use, layer counts, sizes, MISSING ones
  bun bridge/cli.ts sel    [--depth <n>]
  bun bridge/cli.ts export --node <id> --out <file.png> [--scale <n>] [--format PNG|JPG|SVG] [--time <s>[,<s>...]]
                         [--opaque] [--unclipped] [--base]
      --opaque     export at full opacity (layers resting at opacity 0, or under an opacity-0 parent)
      --unclipped  export a copy outside every frame, so no ancestor's "clip content" crops it
      --base       ignore keyframe tracks: layers render their own design values (not with --time)
  bun bridge/cli.ts batch  --manifest <file.json> [--opaque] [--unclipped] [--base]   (per item: "opaque", "unclipped", "base")
  bun bridge/cli.ts tracks --node <id> [--shallow] [--out <label>]   keyframe tracks (motion)
  bun bridge/cli.ts audit  --node <id> [--grow <x>] [--include-hidden] [--all] [--out <label>]
      text overflow check: too tall for its box, a word wider than its box, truncation / max lines,
      clipped by a frame, outside the node, missing font. Measured on hidden copies; file unchanged.
      --grow 1.3  pad every text to 1.3x its length first (longer translations)

Unity exports (images cover exactly the layer's box; rects are measured in the PNG's own pixels):
  bun bridge/cli.ts states --node <component set|frame> --out <folder> [--scale <n>] [--prop State] [--prefix btn]
                         [--where '{"Size":"L"}'] [--opaque] [--base]   one file per variant + <prefix>_states.json
  bun bridge/cli.ts atlas  --node <sheet frame> --out <sheet.png> [--scale <n>]   + sheet.json (rects, Unity bottom-left rects)
  bun bridge/cli.ts slice9 --node <id> --out <file.png> [--scale <n>] [--insets top,right,bottom,left]
      insets: given, else a child named "9slice" over the stretchable middle, else corner radius + stroke.
      Writes file.9slice.json with unitySpriteBorder [L,B,R,T] in texture pixels.

Checks and comparisons:
  bun bridge/cli.ts lint   --node <id> [--include-hidden] [--no-contrast] [--limit <n>] [--out <label>]
      colours not from a style/variable (with matching ones), text without a text style, detached
      instances, low contrast, missing fonts. Read-only.
  bun bridge/cli.ts compare <a.png> <b.png> [--diff <out.png>] [--tolerance 8] [--max-percent <p>]
  bun bridge/cli.ts review save    --node <id> --name <label> [--scale <n>] [--overwrite]
  bun bridge/cli.ts review compare --name <label>     pixel diff + added / removed / changed layers
  bun bridge/cli.ts review list

Safety nets:
  bun bridge/cli.ts checkpoint save --node <id> --name <label> [--overwrite]   copy on a "Bridge checkpoints" page
  bun bridge/cli.ts checkpoint list | restore --name <label> [--apply] | delete --name <label>
  bun bridge/cli.ts journal [--tail <n>]               changes made through the CLI (out/journal.jsonl)

Tokens (variables of one collection):
  bun bridge/cli.ts tokens export --collection <name> --out <file.json>
  bun bridge/cli.ts tokens diff   --file <file.json> [--collection <name>]
  bun bridge/cli.ts tokens import --file <file.json> [--collection <name>] [--apply]

Raw Plugin API (escape hatch; no preview, and changes made before an error stay):
  bun bridge/cli.ts run --code 'return (await getNode("1:2")).name' | --file <script.js>
      the code is the body of async (figma, getNode, log) => { ... }

Plugin panel (the bridge keeps working while hidden):
  bun bridge/cli.ts panel  hide | show | stop

Editing (preview only unless --apply):
  bun bridge/cli.ts edit   --file <ops.json> | --json '<ops>'   [--apply]
  bun bridge/cli.ts set    --node <id> --props '{"opacity":0.5}' [--apply]
  bun bridge/cli.ts text   --node <id> --text "New text"          [--apply]
  bun bridge/cli.ts delete --node <id>                            [--apply]

Component ops (in edit): swap {node, child?, component | componentKey} keeps overrides that still fit
  | replace {nodes:[ids], component, resize?, keepName?} turns each layer into an instance in its place

Motion ops (in edit): keyframes {node, property, keys:[{t, v, ease}]} | untrack {node, property?}
  | retime {node, by?, scale?, property?, max?} | timeline {node, duration}

Images: in fills/strokes use {"type":"IMAGE","file":"<path.png>","scaleMode":"FIT|FILL|TILE"}.`;

if (!cmd || flags.help) { console.log(USAGE); process.exit(cmd ? 0 : 1); }

// ---------- Token (must match the server's) ----------
function readToken(): string {
  if (process.env.FIGMA_BRIDGE_TOKEN) return process.env.FIGMA_BRIDGE_TOKEN;
  const f = join(ROOT, '.bridge-token');
  if (!existsSync(f)) {
    console.error(`No token file at ${f}\n  Start the relay first (it creates the token): bun run bridge/server.ts`);
    process.exit(1);
  }
  return readFileSync(f, 'utf8').trim();
}

// ---------- Single WebSocket round trip ----------
function call(wsCmd: string, params: any): Promise<any> {
  return new Promise((res, rej) => {
    const ws = new WebSocket(`ws://localhost:${PORT}/?role=client&token=${encodeURIComponent(readToken())}`);
    ws.onopen = () => ws.send(JSON.stringify({ cmd: wsCmd, params }));
    ws.onmessage = (e) => {
      const msg = JSON.parse(String(e.data));
      ws.close();
      msg.error ? rej(new Error(msg.error)) : res(msg.result);
    };
    ws.onerror = () => rej(new Error(
      `Cannot connect to ws://localhost:${PORT}\n  Start the relay first: bun run bridge/server.ts\n  Then run the Figma Local Bridge plugin in Figma Desktop\n  (If the relay is running, the token in .bridge-token may not match the server's.)`));
  });
}

/** Output paths: relative paths resolve against the figma-bridge folder */
function writeOut(p: string, data: Uint8Array | string) {
  const abs = resolve(ROOT, p);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, data as any);
  return relative(process.cwd(), abs);
}

function parseJson(text: string, what: string) {
  try {
    return JSON.parse(text);
  } catch (e: any) {
    console.error(`${what} is not valid JSON: ${e.message}`);
    process.exit(1);
  }
}

// Image paints from local files: {"type":"IMAGE","file":"pics/a.png","scaleMode":"FIT"} in fills/strokes.
// The CLI reads the file and sends its bytes (base64) so the plugin can call figma.createImage.
function inlineImageFiles(ops: any) {
  if (!Array.isArray(ops)) return ops;
  for (const op of ops) {
    const props = op && op.props;
    if (!props) continue;
    for (const k of ['fills', 'strokes']) {
      const v = props[k];
      const list = Array.isArray(v) ? v : v ? [v] : [];
      for (const p of list) {
        if (p && p.type === 'IMAGE' && typeof p.file === 'string') {
          const f = resolve(process.cwd(), p.file);
          if (!existsSync(f)) { console.error(`Image file not found: ${f}`); process.exit(1); }
          p.bytes = readFileSync(f).toString('base64');
          delete p.file;
          p.__file = f;
        }
      }
    }
  }
  return ops;
}

// Keep base64 out of the printed change list.
const redact = (v: any) => JSON.stringify(v, (k, x) => (k === 'bytes' ? `<${Math.round((x.length * 3) / 4 / 1024)} KB>` : x));

async function runEdit(ops: any) {
  const apply = !!flags.apply;
  const r = await call('edit', { ops: inlineImageFiles(ops), apply });
  if (r.applied) journal('edit', { ops: JSON.parse(redact(ops)), results: r.results.map((x: any) => ({ i: x.i, op: x.op, id: x.id, name: x.name })) });
  for (const it of r.results) {
    const label = it.name !== undefined ? `${it.type} "${it.name}"` : '';
    console.log(`  #${it.i} ${String(it.op).padEnd(9)} ${String(it.id).padEnd(14)} ${label}${it.note ? '  · ' + it.note : ''}`);
    for (const c of it.changes || []) {
      const from = c.from === undefined ? '' : `${JSON.stringify(c.from)} → `;
      console.log(`       ${c.prop}: ${from}${redact(c.to)}`);
    }
  }
  console.log(!r.applied
    ? `\nPreview only: nothing changed. Run again with --apply to make these changes.`
    : r.undoable === false
      ? `\nApplied ${r.results.length} operation(s). Keyframe changes are not in Figma's undo history: Cmd+Z does not revert them.`
      : `\nApplied ${r.results.length} operation(s).`);
}

// ---------- Journal: every change the CLI made, one JSON line each (out/journal.jsonl) ----------
const JOURNAL = join(ROOT, 'out', 'journal.jsonl');
function journal(kind: string, data: any) {
  try {
    mkdirSync(dirname(JOURNAL), { recursive: true });
    appendFileSync(JOURNAL, JSON.stringify({ at: new Date().toISOString(), kind, ...data }) + '\n');
  } catch (e: any) { console.error(`(journal not written: ${e.message})`); }
}

/** File-name friendly text: "State=Pressed" -> "state-pressed" */
const slug = (s: string) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'x';
const px = (v: number) => Math.round(v * 1000) / 1000;

/** Reads an exported image's real pixel size and the scale between it and the design box. */
function imageScale(base64: string, designW: number, designH: number) {
  const bytes = Buffer.from(base64, 'base64');
  const size = pngSize(bytes);
  const sx = size.w / designW, sy = size.h / designH;
  if (Math.abs(sx - sy) > 0.02) console.error(`Warning: image ${size.w}x${size.h} is not uniformly scaled from ${designW}x${designH}`);
  return { bytes, size, sx, sy };
}

// ---------- Review: a baseline image + node dump, compared later ----------
const REVIEW_DIR = join(ROOT, 'out', 'review');
const STRUCT_FIELDS = ['name', 'type', 'x', 'y', 'w', 'h', 'rotation', 'hidden', 'opacity', 'text', 'fills', 'strokes', 'effects', 'cornerRadius', 'font', 'layout', 'clips'];

function structDiff(before: any[], after: any[]) {
  const a = new Map(before.map((n) => [n.id, n])), b = new Map(after.map((n) => [n.id, n]));
  const added = after.filter((n) => !a.has(n.id)).map((n) => `${n.id} ${n.type} "${n.name}"`);
  const removed = before.filter((n) => !b.has(n.id)).map((n) => `${n.id} ${n.type} "${n.name}"`);
  const changed: string[] = [];
  for (const [id, n] of b) {
    const o = a.get(id);
    if (!o) continue;
    for (const f of STRUCT_FIELDS) {
      const x = JSON.stringify(o[f]), y = JSON.stringify(n[f]);
      if (x !== y) changed.push(`${id} "${n.name}"  ${f}: ${x ?? '-'} → ${y ?? '-'}`);
    }
  }
  return { added, removed, changed };
}

function printDiff(d: ReturnType<typeof diffImages>, diffPath?: string) {
  if (d.resized) console.log(`  sizes differ: the second image was resized to ${d.w}x${d.h} to compare`);
  if (!d.differing) { console.log(`  pixels: identical (max channel difference ${d.maxDelta})`); return; }
  const b = d.box!;
  console.log(`  pixels: ${d.differing} differ (${d.percent.toFixed(2)}%), in box x=${b.x} y=${b.y} ${b.w}x${b.h}, max channel difference ${d.maxDelta}`);
  if (diffPath) console.log(`  diff image (red = changed): ${writeOut(diffPath, encodePng(d.image))}`);
}

// ---------- Tokens: variables of one collection as a JSON file ----------
async function readCollection(collection: string) {
  const r = await call('edit', { ops: [{ op: 'readvars', collection }], apply: false });
  const ch = r.results[0].changes;
  const modes = String(ch[0].to).split(', ');
  const vars: Record<string, Record<string, any>> = {};
  for (const c of ch.slice(1)) vars[c.prop] = c.to;
  return { collection, modes, vars };
}

const tokenType = (v: any) => (typeof v === 'string' && /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(v) ? 'COLOR'
  : typeof v === 'number' ? 'FLOAT' : typeof v === 'boolean' ? 'BOOLEAN' : 'STRING');

// ---------- Commands ----------
async function main() {
  switch (cmd) {
    case 'info': {
      const r = await call('document_info', {});
      console.log(`File: ${r.name}${r.fileKey ? '  (fileKey ' + r.fileKey + ')' : ''}`);
      console.log(`Current page: ${r.currentPage.name}  [${r.currentPage.id}]`);
      console.log(`${r.pages.length} pages:`);
      r.pages.forEach((pg: any) => console.log(`  ${pg.id.padEnd(12)} ${pg.name}`));
      break;
    }

    case 'dump': {
      const node = S('node');
      if (!node) { console.error('dump requires --node <id>'); process.exit(1); }
      const r = await call('node_tree', { nodeId: node, depth: N('depth') ?? null });
      const label = S('out') || node.replace(/[:.]/g, '-');
      const p = writeOut(join('out', 'figma', label + '.json'), JSON.stringify(r, null, 2));
      console.log(`${r.rootName}  —  ${r.count} nodes (via ${r.via})`);
      console.log(`Wrote: ${p}`);
      break;
    }

    case 'motion': {
      const node = S('node');
      if (!node) throw new Error('motion needs --node <id>');
      const r = await call('motion_probe', { nodeId: node });
      const out = `out/figma/motion_${(S('out') || node).replace(/[^\w-]/g, '_')}.json`;
      await Bun.write(out, JSON.stringify(r, null, 2));
      console.log(`${r.nodes.length} nodes with motion-like properties  ->  ${out}`);
      break;
    }

    case 'tracks': {
      const node = S('node');
      if (!node) throw new Error('tracks needs --node <id>');
      const r = await call('tracks', { nodeId: node, deep: !flags.shallow });
      const tl = (r.timelines || []).map((t: any) => `${t.id} ${t.duration}s`).join(', ') || 'none';
      console.log(`${r.rootName}  —  timeline: ${tl}  —  ${r.count} animated node(s)`);
      for (const n of r.nodes) {
        console.log(`  ${n.id}  ${n.type}  "${n.name}"`);
        for (const [prop, t] of Object.entries<any>(n.tracks)) {
          const keys = t.keys.map((k: any) => `${k.t}s=${typeof k.v === 'object' ? JSON.stringify(k.v) : k.v}`).join('  ');
          console.log(`      ${prop.padEnd(14)} ${keys}`);
        }
      }
      if (S('out')) console.log('Wrote: ' + writeOut(join('out', 'figma', S('out') + '.json'), JSON.stringify(r, null, 2)));
      break;
    }

    case 'find': {
      const r = await call('find_nodes', {
        name: S('name'), type: S('type'), text: S('text'),
        allPages: !!flags['all-pages'], limit: N('limit') ?? 50,
        regex: !!flags.regex, nodeId: S('in'), visibleOnly: !!flags.visible,
      });
      console.log(`${r.total} matches${r.total > r.nodes.length ? ` (showing first ${r.nodes.length})` : ''}`);
      for (const n of r.nodes) {
        const size = n.w !== undefined ? `${n.w}x${n.h}` : '-';
        const pos = n.absX !== undefined ? `  @ ${n.absX},${n.absY}` : '';
        const extra = [n.hidden ? 'HIDDEN' : '', n.text ? `"${String(n.text).replace(/\n/g, ' ').slice(0, 30)}"` : '']
          .filter(Boolean).join(' ');
        console.log(`  ${n.id.padEnd(16)}${String(n.type).padEnd(11)}${size.padEnd(12)}${n.name}${pos}${extra ? '  · ' + extra : ''}`);
        if (n.path) console.log(`  ${' '.repeat(16)}└ ${n.path}`);
      }
      break;
    }

    case 'audit': {
      const node = S('node');
      if (!node) throw new Error('audit needs --node <id>');
      const grow = N('grow');
      const r = await call('audit_text', { nodeId: node, includeHidden: !!flags['include-hidden'], grow });
      const flagged = r.texts.filter((t: any) => t.issues.length);
      console.log(`${r.rootName}  —  ${r.textCount} text layer(s)${r.skippedHidden ? `, ${r.skippedHidden} hidden skipped` : ''}`
        + `${r.grow > 1 ? `, text grown ${r.grow}x` : ''}  —  ${flagged.length} with issues`);
      for (const t of flags.all ? r.texts : flagged) {
        const box = t.box ? `${t.box.w}x${t.box.h}` : '-';
        console.log(`  ${t.id.padEnd(16)}${box.padEnd(14)}${String(t.autoResize).padEnd(18)}"${String(t.text).replace(/\n/g, ' ').slice(0, 40)}"  (${t.name})`);
        for (const i of t.issues) console.log(`      ${i.code.padEnd(15)} ${i.msg}`);
      }
      if (S('out')) console.log('Wrote: ' + writeOut(join('out', 'figma', S('out') + '.json'), JSON.stringify(r, null, 2)));
      if (flagged.some((t: any) => t.issues.some((i: any) => !['TRUNCATES', 'MAX_LINES'].includes(i.code) || /cut/.test(i.msg)))) process.exitCode = 2;
      break;
    }

    case 'sel': {
      const r = await call('selection', { depth: N('depth') ?? 2 });
      if (!r.length) { console.log('Nothing is selected in Figma'); break; }
      console.log(JSON.stringify(r, null, 2));
      break;
    }

    case 'export': {
      const node = S('node');
      const out = S('out');
      if (!node || !out) { console.error('export requires --node <id> --out <file>'); process.exit(1); }
      // --time 1.5 renders that moment of the animation; --time 0,1,2.5 writes one file per time (name_t1.5.png)
      const times = S('time') != null ? String(S('time')).split(',').map((x) => Number(x.trim())) : [undefined];
      if (times.some((t) => t !== undefined && !(t >= 0))) { console.error('--time needs seconds >= 0, e.g. --time 1.5 or --time 0,1,2'); process.exit(1); }
      if (B('base') && S('time') != null) { console.error('--base and --time cannot be combined: --base removes the animation, --time renders one moment of it'); process.exit(1); }
      for (const t of times) {
        const r = await call('export_node', { nodeId: node, scale: N('scale') ?? 1, format: S('format'), time: t, opaque: B('opaque'), unclipped: B('unclipped'), base: B('base') });
        const file = times.length > 1 ? out.replace(/(\.[a-z]+)?$/i, (ext) => `_t${t}${ext || ''}`) : out;
        const p = writeOut(file, Buffer.from(r.base64, 'base64'));
        const at = t !== undefined ? `, at ${t}s: ${r.animated} animated layer(s)${r.skipped ? ', not baked: ' + r.skipped.join(' ') : ''}` : '';
        console.log(`Wrote: ${p}  (${r.format} @${r.scale}x, design size ${r.designW}x${r.designH}${notes(r)}${at})`);
      }
      break;
    }

    case 'batch': {
      const mf = S('manifest');
      if (!mf) { console.error('batch requires --manifest <file.json>'); process.exit(1); }
      const items = JSON.parse(readFileSync(resolve(ROOT, mf), 'utf8'));
      const r = await call('export_nodes', { nodes: items, scale: N('scale') ?? 1, format: S('format'), time: N('time'), opaque: B('opaque'), unclipped: B('unclipped'), base: B('base') });
      let ok = 0;
      for (const it of r.results) {
        if (it.error) { console.error(`  Failed ${it.nodeId}: ${it.error}`); continue; }
        if (!it.out) { console.error(`  Skipped ${it.nodeId}: no out path in manifest`); continue; }
        const p = writeOut(it.out, Buffer.from(it.base64, 'base64'));
        console.log(`  ${it.name} → ${p}  (${it.designW}x${it.designH} @${it.scale}x${notes(it)})`);
        ok++;
      }
      console.log(`\nBatch export done: ${ok}/${r.count}`);
      if (ok < r.count) process.exit(1);
      break;
    }

    case 'panel': {
      const action = argv[1];
      if (!['show', 'hide', 'stop'].includes(action)) { console.error('panel requires show, hide or stop'); process.exit(1); }
      await call('panel', { action });
      console.log({
        show: 'Plugin panel shown.',
        hide: 'Plugin panel hidden. The bridge is still connected.',
        stop: 'Plugin stopped. Run it again in Figma to reconnect.',
      }[action]);
      break;
    }

    case 'edit': {
      const file = S('file');
      const json = S('json');
      if (!file && !json) { console.error('edit requires --file <ops.json> or --json \'<ops>\''); process.exit(1); }
      const ops = file ? parseJson(readFileSync(resolve(ROOT, file), 'utf8'), file) : parseJson(json!, '--json');
      await runEdit(ops);
      break;
    }

    case 'set': {
      const node = S('node');
      const props = S('props');
      if (!node || !props) { console.error('set requires --node <id> --props \'{...}\''); process.exit(1); }
      await runEdit([{ op: 'set', node, props: parseJson(props, '--props') }]);
      break;
    }

    case 'text': {
      const node = S('node');
      const text = S('text');
      if (!node || text === undefined) { console.error('text requires --node <id> --text "..."'); process.exit(1); }
      await runEdit([{ op: 'set', node, props: { characters: text } }]);
      break;
    }

    case 'delete': {
      const node = S('node');
      if (!node) { console.error('delete requires --node <id>'); process.exit(1); }
      await runEdit([{ op: 'delete', node }]);
      break;
    }

    case 'fonts': {
      const r = await call('fonts', { nodeId: S('node') });
      console.log(`${r.rootName}  —  ${r.textCount} text layer(s), ${r.fonts.length} font(s)`);
      for (const f of r.fonts) {
        console.log(`  ${(f.installed ? '' : 'MISSING ').padEnd(8)}${`${f.family} ${f.style}`.padEnd(34)} ${String(f.nodes).padStart(4)} layer(s)  sizes ${f.sizes.join(', ')}  e.g. ${f.sample.join(' ')}`);
      }
      if (S('out')) console.log('Wrote: ' + writeOut(join('out', 'figma', S('out') + '.json'), JSON.stringify(r, null, 2)));
      if (r.fonts.some((f: any) => !f.installed)) process.exitCode = 2;
      break;
    }

    case 'states': {
      // One file per variant: <dir>/<prefix>_<prop-values>.png + <prefix>_states.json
      const node = S('node'), dir = S('out');
      if (!node || !dir) throw new Error('states needs --node <component set or frame> --out <folder>');
      const where = S('where') ? parseJson(S('where')!, '--where') : undefined;
      const r = await call('export_states', { nodeId: node, scale: N('scale') ?? 1, format: S('format'), where, opaque: B('opaque'), unclipped: B('unclipped'), base: B('base') });
      const only = S('prop');
      const prefix = S('prefix') ?? slug(r.rootName);
      const ext = '.' + String(S('format') || 'png').toLowerCase();
      const manifest: any = { source: { id: r.rootId, name: r.rootName }, scale: N('scale') ?? 1, props: r.props, states: [] };
      const used = new Set<string>();
      for (const s of r.states) {
        const part = s.props ? (only ? slug(s.props[only] ?? 'none') : Object.values(s.props).map((v: any) => slug(v)).join('_')) : slug(s.name);
        let file = `${prefix}_${part}${ext}`;
        for (let k = 2; used.has(file); k++) file = `${prefix}_${part}-${k}${ext}`;
        used.add(file);
        const p = writeOut(join(dir, file), Buffer.from(s.base64, 'base64'));
        manifest.states.push({ file, id: s.nodeId, name: s.name, props: s.props, designW: s.designW, designH: s.designH });
        console.log(`  ${p}  (${s.designW}x${s.designH}${s.props ? '  ' + JSON.stringify(s.props) : ''}${notes(s)})`);
      }
      console.log('Wrote: ' + writeOut(join(dir, `${prefix}_states.json`), JSON.stringify(manifest, null, 2)));
      break;
    }

    case 'atlas': {
      // The sheet frame's visible direct children are the sprites. Rects are measured in the PNG's own pixels.
      const node = S('node'), out = S('out');
      if (!node || !out) throw new Error('atlas needs --node <sheet frame> --out <file.png>');
      const r = await call('export_atlas', { nodeId: node, scale: N('scale') ?? 1, opaque: B('opaque') });
      const { bytes, size, sx, sy } = imageScale(r.image.base64, r.frame.w, r.frame.h);
      const p = writeOut(out, bytes);
      const sprites = r.sprites.map((s: any) => {
        const x = Math.round(s.x * sx), y = Math.round(s.y * sy), w = Math.round(s.w * sx), h = Math.round(s.h * sy);
        // Unity's sprite rect has its origin at the bottom-left of the texture
        return { name: s.name, id: s.id, x, y, w, h, unity: { x, y: size.h - y - h, w, h }, outside: s.outside || undefined };
      });
      const manifest = { image: basename(out), size, scale: px(sx), sprites };
      const mp = writeOut(out.replace(/\.png$/i, '') + '.json', JSON.stringify(manifest, null, 2));
      console.log(`Wrote: ${p}  (${size.w}x${size.h}, ${sprites.length} sprite(s))\nWrote: ${mp}`);
      for (const s of sprites) if (s.outside) console.error(`  Warning: "${s.name}" reaches outside the sheet frame; the image cuts it off`);
      if (r.duplicateNames.length) console.error(`  Warning: duplicate sprite names: ${r.duplicateNames.join(', ')}`);
      break;
    }

    case 'slice9': {
      const node = S('node'), out = S('out');
      if (!node || !out) throw new Error('slice9 needs --node <id> --out <file.png> [--insets top,right,bottom,left]');
      let insets;
      if (S('insets')) {
        const v = S('insets')!.split(',').map(Number);
        if (v.length !== 4 || v.some((x) => !(x >= 0))) throw new Error('--insets needs four numbers: top,right,bottom,left (design pixels)');
        insets = { top: v[0], right: v[1], bottom: v[2], left: v[3] };
      }
      const r = await call('export_9slice', { nodeId: node, scale: N('scale') ?? 1, insets, opaque: B('opaque') });
      const { bytes, size, sx, sy } = imageScale(r.image.base64, r.design.w, r.design.h);
      const p = writeOut(out, bytes);
      const i = r.insets;
      const pxi = { top: Math.round(i.top * sy), right: Math.round(i.right * sx), bottom: Math.round(i.bottom * sy), left: Math.round(i.left * sx) };
      const desc = {
        image: basename(out), size, scale: px(sx), source: r.source,
        design: { w: r.design.w, h: r.design.h, insets: { top: px(i.top), right: px(i.right), bottom: px(i.bottom), left: px(i.left) } },
        insets: pxi,
        // TextureImporter.spriteBorder / Sprite Editor border: Vector4(left, bottom, right, top) in texture pixels
        unitySpriteBorder: [pxi.left, pxi.bottom, pxi.right, pxi.top],
      };
      const dp = writeOut(out.replace(/\.png$/i, '') + '.9slice.json', JSON.stringify(desc, null, 2));
      console.log(`Wrote: ${p}  (${size.w}x${size.h}, insets from ${r.source})\nWrote: ${dp}\n  Unity spriteBorder (L,B,R,T): ${desc.unitySpriteBorder.join(', ')}`);
      break;
    }

    case 'lint': {
      const node = S('node');
      if (!node) throw new Error('lint needs --node <id>');
      const r = await call('lint', { nodeId: node, includeHidden: !!flags['include-hidden'], contrast: !flags['no-contrast'] });
      const lim = N('limit') ?? 20;
      console.log(`${r.rootName}  —  ${r.visited} layer(s) checked`);
      console.log(`\nColours not from a style or variable: ${r.literalColors.length}`);
      for (const c of r.literalColors.slice(0, lim)) {
        const hint = c.variables ? `  → variable ${c.variables.join(' / ')}` : c.paintStyles ? `  → style ${c.paintStyles.join(' / ')}` : '';
        console.log(`  ${c.hex}  ${String(c.count).padStart(4)}x  e.g. ${c.sample.join(' ')}${hint}`);
      }
      if (r.literalColors.length > lim) console.log(`  … ${r.literalColors.length - lim} more (--limit)`);
      const byCode: Record<string, any[]> = {};
      for (const i of r.issues) (byCode[i.code] ||= []).push(i);
      for (const code of Object.keys(byCode)) {
        const list = byCode[code];
        console.log(`\n${code} (${list[0].level}): ${list.length}`);
        for (const i of list.slice(0, lim)) console.log(`  ${i.id.padEnd(16)} "${i.name}"  ${i.msg}`);
        if (list.length > lim) console.log(`  … ${list.length - lim} more`);
      }
      if (S('out')) console.log('\nWrote: ' + writeOut(join('out', 'figma', S('out') + '.json'), JSON.stringify(r, null, 2)));
      if (r.issues.some((i: any) => i.level === 'error')) process.exitCode = 2;
      break;
    }

    case 'run': {
      // Raw Plugin API code: the body of async (figma, getNode, log) => { ... }. Changes made before an error stay.
      const code = S('file') ? readFileSync(resolve(process.cwd(), S('file')!), 'utf8') : S('code');
      if (!code) throw new Error('run needs --code \'<js>\' or --file <script.js>');
      const r = await call('run', { code });
      for (const l of r.logs) console.log(l);
      if (r.value !== undefined) console.log(JSON.stringify(r.value, null, 2));
      if (r.changes) {
        console.log(`(${r.changes} document change(s))`);
        journal('run', { code, changes: r.changes });
      }
      break;
    }

    case 'checkpoint': {
      const action = argv[1];
      if (!['save', 'list', 'restore', 'delete'].includes(action)) throw new Error('checkpoint needs save | list | restore | delete');
      const r = await call('checkpoint', { action, nodeId: S('node'), label: S('name'), overwrite: !!flags.overwrite, apply: !!flags.apply });
      if (action === 'list') {
        if (!r.checkpoints.length) console.log('No checkpoints in this file');
        for (const c of r.checkpoints) console.log(`  ${c.label.padEnd(20)} ${c.nodeId.padEnd(14)} "${c.name}"  page ${c.page}  saved ${c.savedAt}`);
      } else if (action === 'save') {
        console.log(`Saved checkpoint "${r.saved}" of "${r.name}" (${r.nodeId}) as a copy on the "Bridge checkpoints" page`);
        journal('checkpoint', { action, ...r });
      } else if (action === 'restore') {
        const what = r.replaces ? `replace ${r.replaces.id} "${r.replaces.name}"` : `re-create it (the layer is gone) in "${r.into.name}"`;
        if (!r.applied) console.log(`Restore "${r.restore}" would ${what}.\nPreview only: run again with --apply. The restored layer gets a new id.`);
        else { console.log(`Restored "${r.restore}": new id ${r.newId}`); journal('checkpoint', { action, ...r }); }
      } else {
        console.log(`Deleted checkpoint "${r.deleted}"`);
        journal('checkpoint', { action, ...r });
      }
      break;
    }

    case 'compare': {
      // Two PNG files on disk, e.g. a Figma export and a Unity screenshot
      const [fa, fb] = [argv[1], argv[2]];
      if (!fa || !fb || fa.startsWith('--') || fb.startsWith('--')) throw new Error('compare needs two PNG files: compare a.png b.png [--diff out.png] [--tolerance 8]');
      const a = decodePng(readFileSync(resolve(process.cwd(), fa))), b = decodePng(readFileSync(resolve(process.cwd(), fb)));
      console.log(`${fa} (${a.w}x${a.h})  vs  ${fb} (${b.w}x${b.h})`);
      const d = diffImages(a, b, N('tolerance') ?? 8);
      printDiff(d, S('diff') ? resolve(process.cwd(), S('diff')!) : undefined);
      if (d.percent > (N('max-percent') ?? 0)) process.exitCode = 2;
      break;
    }

    case 'review': {
      // save: export + dump of a node as a baseline. compare: export + dump again, diff pixels and layers.
      const action = argv[1], name = S('name');
      if (!['save', 'compare', 'list'].includes(action)) throw new Error('review needs save | compare | list');
      if (action === 'list') {
        if (!existsSync(REVIEW_DIR)) { console.log('No review baselines'); break; }
        for (const d of readdirSync(REVIEW_DIR)) {
          const m = join(REVIEW_DIR, d, 'baseline.json');
          if (existsSync(m)) { const j = JSON.parse(readFileSync(m, 'utf8')); console.log(`  ${d.padEnd(20)} ${j.nodeId.padEnd(14)} "${j.rootName}"  ${j.savedAt}`); }
        }
        break;
      }
      if (!name || !/^[\w.-]+$/.test(name)) throw new Error('review needs --name <label> (letters, digits, _ . -)');
      const dir = join(REVIEW_DIR, name);
      const meta = join(dir, 'baseline.json');
      const base = action === 'compare' ? (existsSync(meta) ? JSON.parse(readFileSync(meta, 'utf8')) : null) : null;
      if (action === 'compare' && !base) throw new Error(`no baseline "${name}" (review save first)`);
      const node = S('node') ?? base?.nodeId;
      if (!node) throw new Error('review save needs --node <id>');
      const scale = N('scale') ?? base?.scale ?? 1;
      const img = await call('export_node', { nodeId: node, scale, opaque: B('opaque'), base: B('base') });
      const tree = await call('node_tree', { nodeId: node });
      const png = Buffer.from(img.base64, 'base64');
      if (action === 'save') {
        if (existsSync(meta) && !flags.overwrite) throw new Error(`baseline "${name}" exists; pass --overwrite`);
        writeOut(join(dir, 'baseline.png'), png);
        writeOut(meta, JSON.stringify({ nodeId: node, rootName: tree.rootName, scale, savedAt: new Date().toISOString(), nodes: tree.nodes }, null, 2));
        const sz = pngSize(png);
        console.log(`Saved baseline "${name}": ${tree.rootName} (${tree.count} layers, image ${sz.w}x${sz.h}) in ${relative(process.cwd(), dir)}`);
        break;
      }
      writeOut(join(dir, 'current.png'), png);
      console.log(`Review "${name}": ${tree.rootName} now vs baseline from ${base.savedAt}`);
      const d = diffImages(decodePng(readFileSync(join(dir, 'baseline.png'))), decodePng(png), N('tolerance') ?? 8);
      printDiff(d, join(dir, 'diff.png'));
      const sd = structDiff(base.nodes, tree.nodes);
      const lim = N('limit') ?? 40;
      console.log(`  layers: ${sd.added.length} added, ${sd.removed.length} removed, ${sd.changed.length} property change(s)`);
      for (const [label, list] of [['+', sd.added], ['-', sd.removed], ['~', sd.changed]] as const) {
        for (const l of list.slice(0, lim)) console.log(`    ${label} ${l}`);
        if (list.length > lim) console.log(`    ${label} … ${list.length - lim} more (--limit)`);
      }
      if (d.differing || sd.added.length || sd.removed.length || sd.changed.length) process.exitCode = 2;
      break;
    }

    case 'tokens': {
      // export / diff / import the variables of one collection as {collection, modes, vars:{name:{mode:value}}}
      const action = argv[1], col = S('collection');
      if (!['export', 'diff', 'import'].includes(action)) throw new Error('tokens needs export | diff | import');
      if (action === 'export') {
        if (!col || !S('out')) throw new Error('tokens export needs --collection <name> --out <file.json>');
        const t = await readCollection(col);
        console.log(`Wrote: ${writeOut(S('out')!, JSON.stringify(t, null, 2))}  (${Object.keys(t.vars).length} variables, modes ${t.modes.join(', ')})`);
        const aliases = Object.values(t.vars).flatMap((v) => Object.values(v)).filter((x) => typeof x === 'string' && x.startsWith('alias:')).length;
        if (aliases) console.log(`  ${aliases} value(s) are aliases to other variables: export keeps their ids, import skips them`);
        break;
      }
      const file = S('file');
      if (!file) throw new Error(`tokens ${action} needs --file <tokens.json>`);
      const want = parseJson(readFileSync(resolve(ROOT, file), 'utf8'), file);
      const name = col || want.collection;
      let live: Awaited<ReturnType<typeof readCollection>> | null = null;
      try { live = await readCollection(name); } catch (e: any) { if (!/no variable collection/.test(e.message)) throw e; }
      const lines: string[] = [];
      for (const [v, vals] of Object.entries<any>(want.vars)) {
        const cur = live?.vars[v];
        if (!cur) { lines.push(`  + ${v}  ${JSON.stringify(vals)}`); continue; }
        for (const [m, val] of Object.entries(vals)) {
          const a = typeof cur[m] === 'string' ? cur[m].toUpperCase() : cur[m], b = typeof val === 'string' ? (val as string).toUpperCase() : val;
          if (a !== b) lines.push(`  ~ ${v} [${m}]  ${JSON.stringify(cur[m])} → ${JSON.stringify(val)}`);
        }
      }
      for (const v of Object.keys(live?.vars || {})) if (!(v in want.vars)) lines.push(`  - ${v}  (only in Figma; import does not delete it)`);
      console.log(`Collection "${name}"${live ? '' : ' (does not exist yet)'}: ${lines.length} difference(s)`);
      for (const l of lines) console.log(l);
      if (action === 'diff') { if (lines.length) process.exitCode = 2; break; }
      const vars = Object.entries<any>(want.vars).map(([n, vals]) => {
        const values: Record<string, any> = {};
        for (const [m, v] of Object.entries(vals)) if (!(typeof v === 'string' && v.startsWith('alias:'))) values[m] = v;
        return { name: n, type: tokenType(Object.values(values)[0]), values };
      });
      await runEdit([{ op: 'variables', collection: name, modes: want.modes, vars }]);
      break;
    }

    case 'journal': {
      if (!existsSync(JOURNAL)) { console.log('No journal yet'); break; }
      const lines = readFileSync(JOURNAL, 'utf8').trim().split('\n');
      for (const l of lines.slice(-(N('tail') ?? 20))) {
        const j = JSON.parse(l);
        const what = j.kind === 'edit' ? j.results.map((x: any) => `${x.op} ${x.id}`).join(', ')
          : j.kind === 'run' ? `${j.changes} change(s): ${String(j.code).replace(/\s+/g, ' ').slice(0, 80)}`
          : `${j.action} ${j.saved || j.restored || j.restore || j.deleted || ''}`;
        console.log(`  ${j.at}  ${j.kind.padEnd(10)} ${what.slice(0, 160)}`);
      }
      console.log(`(${lines.length} entries in ${relative(process.cwd(), JOURNAL)})`);
      break;
    }

    default:
      console.error(`Unknown command: ${cmd}\n\n${USAGE}`);
      process.exit(1);
  }
}

main().catch((e) => { console.error('Failed:', e.message || e); process.exit(1); });
