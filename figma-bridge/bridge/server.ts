// Figma Local Bridge — local WebSocket relay
//   Figma plugin (?role=figma) <-> this relay <-> CLI / AI client (?role=client)
//
// Start: bun run bridge/server.ts
//
// Default port 3056. Override with FIGMA_BRIDGE_PORT (then also update PORT in plugin/ui.html
// and allowedDomains in plugin/manifest.json).
//
// Security: the relay listens on localhost only. Clients (the CLI) must also send a secret token,
// so web pages open in your browser and other programs cannot read or edit your Figma file.
// The token is created on first start in figma-bridge/.bridge-token (readable only by you),
// or set FIGMA_BRIDGE_TOKEN.

import { randomBytes, timingSafeEqual } from 'crypto';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';

type WsData = { role: string; origin: string | null };
type Pending = { client: Bun.ServerWebSocket<WsData>; timer: ReturnType<typeof setTimeout> };

const PORT = Number(process.env.FIGMA_BRIDGE_PORT || 3056);

// A batch export (dozens of images) can be tens of MB in one reply, so allow a long timeout
const TIMEOUT_MS = Number(process.env.FIGMA_BRIDGE_TIMEOUT_MS || 300_000);
const MAX_PAYLOAD = 512 * 1024 * 1024;

const TOKEN_FILE = join(import.meta.dir, '..', '.bridge-token');

// FIGMA_BRIDGE_READONLY=1: refuse every command that changes the file (exports and previews still work;
// exports only change layers temporarily and put them back).
const READONLY = process.env.FIGMA_BRIDGE_READONLY === '1';
function writeRefused(cmd: string, params: any): string | null {
  if (!READONLY) return null;
  if (cmd === 'edit' && params && params.apply) return 'edit --apply';
  if (cmd === 'run') return 'run';
  if (cmd === 'checkpoint' && params && params.action !== 'list' && !(params.action === 'restore' && !params.apply)) return 'checkpoint ' + params.action;
  return null;
}

function loadToken(): string {
  if (process.env.FIGMA_BRIDGE_TOKEN) return process.env.FIGMA_BRIDGE_TOKEN;
  if (existsSync(TOKEN_FILE)) return readFileSync(TOKEN_FILE, 'utf8').trim();
  const t = randomBytes(24).toString('hex');
  writeFileSync(TOKEN_FILE, t + '\n', { mode: 0o600 });
  console.log(`[bridge] created token file ${TOKEN_FILE}`);
  return t;
}
const TOKEN = loadToken();

function tokenOk(t: string | null): boolean {
  if (!t) return false;
  const a = Buffer.from(t);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

let figmaWs: Bun.ServerWebSocket<WsData> | null = null;
const pending = new Map<string, Pending>();
let seq = 0;

const server = Bun.serve<WsData>({
  port: PORT,
  hostname: 'localhost',
  fetch(req, srv) {
    const url = new URL(req.url);
    const role = url.searchParams.get('role') || 'client';
    const origin = req.headers.get('origin');
    if (role === 'figma') {
      // The plugin's UI iframe has an opaque origin ("null"). A normal web page sends its own origin.
      if (origin && origin !== 'null') {
        console.log(`[bridge] rejected plugin connection from origin ${origin}`);
        return new Response('forbidden', { status: 403 });
      }
    } else if (!tokenOk(url.searchParams.get('token'))) {
      console.log(`[bridge] rejected client: missing or wrong token${origin ? ` (origin ${origin})` : ''}`);
      return new Response('unauthorized', { status: 401 });
    }
    if (srv.upgrade(req, { data: { role, origin } })) return;
    return new Response('figma-local-bridge: websocket only', { status: 400 });
  },
  websocket: {
    maxPayloadLength: MAX_PAYLOAD,
    open(ws) {
      if (ws.data.role === 'figma') {
        figmaWs = ws;
        console.log(`[bridge] Figma plugin connected (origin ${ws.data.origin ?? 'none'})`);
      }
    },
    message(ws, raw) {
      let msg: any;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }

      // Plugin reply -> route back to the client that sent the request
      if (ws.data.role === 'figma') {
        const p = pending.get(msg.id);
        if (p) {
          clearTimeout(p.timer);
          pending.delete(msg.id);
          p.client.send(JSON.stringify(msg));
        }
        return;
      }

      // Client command -> forward to the plugin
      const id = msg.id || `c${++seq}`;
      const refused = writeRefused(msg.cmd, msg.params);
      if (refused) {
        ws.send(JSON.stringify({ id, error: `read-only bridge (FIGMA_BRIDGE_READONLY=1): ${refused} is refused` }));
        return;
      }
      if (!figmaWs) {
        ws.send(JSON.stringify({
          id,
          error: 'Figma plugin not connected: run the Figma Local Bridge plugin in Figma Desktop and keep its panel open',
        }));
        return;
      }
      const timer = setTimeout(() => {
        pending.delete(id);
        ws.send(JSON.stringify({ id, error: `timeout after ${TIMEOUT_MS}ms` }));
      }, TIMEOUT_MS);
      pending.set(id, { client: ws, timer });
      console.log(`[bridge] → ${msg.cmd} ${JSON.stringify(msg.params || {}).slice(0, 120)}`);
      figmaWs.send(JSON.stringify({ id, cmd: msg.cmd, params: msg.params || {} }));
    },
    close(ws, code, reason) {
      if (ws.data.role === 'figma' && figmaWs === ws) {
        figmaWs = null;
        // Close codes: 1000 = normal (panel closed / plugin stopped), 1001 = page left,
        // 1006 = abnormal (process killed / crashed), 1009 = message exceeded maxPayloadLength
        console.log(`[bridge] Figma plugin disconnected  code=${code} reason=${reason || '(none)'}`);
      }
    },
  },
});

console.log(`[bridge] ws://localhost:${server.port}  (plugin ?role=figma / client ?role=client)${READONLY ? '  READ-ONLY' : ''}`);
