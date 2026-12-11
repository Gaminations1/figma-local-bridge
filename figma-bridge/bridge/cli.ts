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

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join, relative, resolve } from 'path';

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

Plugin panel (the bridge keeps working while hidden):
  bun bridge/cli.ts panel  hide | show | stop

Editing (preview only unless --apply):
  bun bridge/cli.ts edit   --file <ops.json> | --json '<ops>'   [--apply]
  bun bridge/cli.ts set    --node <id> --props '{"opacity":0.5}' [--apply]
  bun bridge/cli.ts text   --node <id> --text "New text"          [--apply]
  bun bridge/cli.ts delete --node <id>                            [--apply]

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
      : `\nApplied ${r.results.length} operation(s) as one undo step (Cmd+Z in Figma reverts it).`);
}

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

    default:
      console.error(`Unknown command: ${cmd}\n\n${USAGE}`);
      process.exit(1);
  }
}

main().catch((e) => { console.error('Failed:', e.message || e); process.exit(1); });
