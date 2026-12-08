// The local reader server. Binds to 127.0.0.1 only and is the single writer of
// state while it runs: hooks POST their events here instead of touching files.
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { extname, join, normalize, relative, isAbsolute } from 'node:path';
import { ROOT, VERSION } from './rosary.mjs';
import { validPosition } from '../app/rosary-core.js';
import { applyHook, ensureDailyPosition, logError, readJson, setPosition, writeJson } from './state.mjs';
import * as desktop from './window.mjs';

export const DEFAULT_PORT = Number(process.env.ROSARY_TURN_PORT) || 47115;
const IDLE_EXIT_MS = 30 * 60 * 1000;
const REOPEN_GUARD_MS = 15 * 1000;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

// Only these directories are ever served.
const STATIC = { '/': join(ROOT, 'app') };
// The curtain hosts load /notch.html; it is the same page as /, which switches on its pathname.
const PAGE_ALIASES = { '/': 'index.html', '/notch.html': 'index.html' };

export function snapshot() {
  const agent = readJson('agent.json');
  return {
    position: ensureDailyPosition(),
    agent,
    config: readJson('config.json'),
    // Whether the reader can offer "Back to Claude/Codex" (macOS + a known host app).
    canSwitch: desktop.canSwitch() && desktop.validBundleId(agent.host),
    // The reader reloads itself when this differs from its own version (after an update).
    version: VERSION,
  };
}

// win: window control, injectable for tests (see src/window.mjs).
// onShutdown: what /api/shutdown does after closing (a newer version takes over).
export function startServer({ port = DEFAULT_PORT, win = desktop, idleExit = true, onShutdown = () => process.exit(0) } = {}) {
  // Connected readers (SSE responses) → 'window' | 'notch'
  const clients = new Map();
  let lastActivity = Date.now();
  let lastOpen = 0;
  let url = `http://127.0.0.1:${port}/`;

  const countOf = (kind) => [...clients.values()].filter((k) => k === kind).length;
  // Which surface the reader uses: the notch where a host for it exists
  // (macOS by default, Windows when asked for), the reader window otherwise.
  const surface = () => {
    const want = readJson('config.json').surface;
    if (want === 'window' || typeof win.notchSupported !== 'function') return 'window';
    return win.notchSupported({ explicit: want === 'notch' }) ? 'notch' : 'window';
  };
  const current = () => ({ ...snapshot(), surface: surface(), notchBuild: win.notchBuild?.() || null });

  const broadcast = () => {
    const data = `data: ${JSON.stringify(current())}\n\n`;
    for (const res of clients.keys()) res.write(data);
  };

  // Opens the reader for a new turn if none is showing. The notch host takes
  // a few seconds the very first time (it is compiled on this machine).
  const maybeOpen = async (force = false) => {
    if (!force && (!readJson('config.json').autoOpen || Date.now() - lastOpen < REOPEN_GUARD_MS)) return false;
    if (surface() === 'notch') {
      if (countOf('notch') > 0) return false;
      lastOpen = Date.now();
      if (await win.openNotch(url)) return true;
    }
    if (clients.size > 0) return false;
    lastOpen = Date.now();
    win.openWindow(url);
    return true;
  };

  // Windows notch host: it can't receive messages from the page directly, so
  // the page POSTs them here and the host long-polls for the latest state.
  let surfaceState = { seq: 0, open: false, height: 0, chrome: 0, focus: false, quit: false };
  const surfaceWaiters = new Set();
  const updateSurface = (msg) => {
    const s = { ...surfaceState, focus: false };
    if (msg.type === 'open') Object.assign(s, { open: true, focus: Boolean(msg.focus) });
    else if (msg.type === 'close') s.open = false;
    else if (msg.type === 'quit') s.quit = true;
    else if (msg.type === 'height') {
      s.height = Math.max(0, Math.min(600, Number(msg.value) || 0));
      s.chrome = Math.max(0, Math.min(120, Number(msg.chrome) || 0));
    } else return;
    s.seq = surfaceState.seq + 1;
    surfaceState = s;
    for (const w of surfaceWaiters) w();
  };

  // "Balancing": while the agent works the reader is full size and in front;
  // when the agent needs you (or is done) it collapses to a small strip and the
  // agent's app comes to the front. Its previous size is restored afterwards.
  let savedBounds = null;
  // Float mode: the reader lives in an always-on-top card, so the main window
  // stays tucked away and nothing is moved automatically.
  let floating = false;
  const collapse = async () => {
    if (clients.size === 0) return;
    const w = await win.readerWindow(port);
    if (!w) return;
    const [x1, y1, x2, y2] = w.bounds;
    if (y2 - y1 > win.COMPACT.height + 40) savedBounds = w.bounds; // don't save an already-collapsed size
    await win.setReaderBounds(w, [x1, y1, x1 + win.COMPACT.width, y1 + win.COMPACT.height]);
  };
  const fullAt = (x1, y1) => [x1, y1, x1 + win.FULL.width, y1 + win.FULL.height];
  const tooBig = ([x1, y1, x2, y2]) => x2 - x1 > win.MAX.width || y2 - y1 > win.MAX.height;
  const expand = async () => {
    if (clients.size === 0) return;
    const w = await win.readerWindow(port);
    if (!w) return;
    const target = savedBounds && !tooBig(savedBounds) ? savedBounds : fullAt(...(savedBounds || w.bounds));
    await win.setReaderBounds(w, target, { front: true });
  };
  // Chrome may restore a remembered (even full-screen) size for a new app
  // window; right after we open one, put it back to the reader's own size.
  const fitNewWindow = async () => {
    const w = await win.readerWindow(port);
    if (w && tooBig(w.bounds)) await win.setReaderBounds(w, fullAt(w.bounds[0], w.bounds[1]));
  };
  const backToAgent = async () => {
    const { host } = readJson('agent.json');
    if (!floating) await collapse();
    return win.focusApp(host);
  };
  const autoSwitch = (event) => {
    // The notch opens and folds on its own (app/notch.js); windows stay put.
    if (floating || countOf('notch') > 0 || !readJson('config.json').autoSwitch) return Promise.resolve();
    if (event === 'needs-you' || event === 'stop') return backToAgent();
    if (event === 'start' || event === 'resume') return expand();
    return Promise.resolve();
  };

  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': MIME['.json'], 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  const readBody = (req) =>
    new Promise((resolve, reject) => {
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (c) => {
        raw += c;
        if (raw.length > 4096) reject(new Error('body too large'));
      });
      req.on('end', () => {
        try {
          resolve(raw ? JSON.parse(raw) : {});
        } catch (e) {
          reject(e);
        }
      });
    });

  const server = http.createServer(async (req, res) => {
    lastActivity = Date.now();
    // Refuse anything not addressed to us (DNS-rebinding guard).
    const host = req.headers.host || '';
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return json(res, 403, { error: 'forbidden host' });
    const { pathname } = new URL(req.url, url);

    try {
      if (req.method === 'POST') {
        const origin = req.headers.origin;
        if (origin && origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`)
          return json(res, 403, { error: 'forbidden origin' });
        if (!String(req.headers['content-type']).startsWith('application/json'))
          return json(res, 415, { error: 'json only' });
        const body = await readBody(req);

        if (pathname === '/api/position') {
          const pos = validPosition(body);
          if (!pos) return json(res, 400, { error: 'invalid position' });
          setPosition(pos);
          broadcast();
          return json(res, 200, current());
        }
        if (pathname === '/api/config') {
          const config = readJson('config.json');
          if (body.timeZone !== undefined) {
            try { new Intl.DateTimeFormat('en', { timeZone: body.timeZone }).format(); }
            catch { return json(res, 400, { error: 'invalid timezone' }); }
            config.timeZone = body.timeZone;
          }
          writeJson('config.json', config);
          broadcast();
          return json(res, 200, current());
        }
        if (pathname === '/api/hook') {
          if (!['start', 'needs-you', 'resume', 'stop'].includes(body.event)) return json(res, 400, { error: 'invalid hook event' });
          if (!readJson('config.json').enabled) return json(res, 200, { ok: true, clients: clients.size });
          const before = readJson('agent.json').status;
          const after = applyHook(body.event, { agent: body.agent, session_id: body.session_id, host: body.host }).status;
          broadcast();
          // Reply first so the hook returns immediately; windows move afterwards.
          json(res, 200, { ok: true, clients: clients.size });
          if (body.event === 'start' && (await maybeOpen().catch((e) => (logError(e), false)))) return;
          if (body.event === 'start' || after !== before) await autoSwitch(body.event).catch(logError);
          return;
        }
        if (pathname === '/api/back-to-agent') return json(res, 200, { focused: await backToAgent() });
        if (pathname === '/api/expand') {
          await expand();
          return json(res, 200, { ok: true });
        }
        if (pathname === '/api/float') {
          floating = Boolean(body.on);
          json(res, 200, { floating });
          // Tuck the main window away while the card floats; bring it back after.
          await (floating ? collapse() : expand()).catch(logError);
          return;
        }
        // "Open the full reader" (CLI, or ⤢ in the notch): the window, with search and Go to.
        if (pathname === '/api/open') {
          const opened = countOf('window') === 0;
          if (opened) {
            lastOpen = Date.now();
            win.openWindow(url);
          }
          return json(res, 200, { opened, clients: clients.size });
        }
        if (pathname === '/api/surface') {
          updateSurface(body);
          return json(res, 200, { seq: surfaceState.seq });
        }
        if (pathname === '/api/surface/relaunch') {
          // An updated notch host: start it once the old one has gone.
          json(res, 200, { ok: true });
          setTimeout(() => {
            if (surface() === 'notch' && countOf('notch') === 0) Promise.resolve(win.openNotch(url)).catch(logError);
          }, 1500);
          return;
        }
        if (pathname === '/api/shutdown') {
          // A hook from a newer plugin version asks this (older) server to step aside.
          json(res, 200, { ok: true, version: VERSION });
          clearInterval(heartbeat);
          for (const c of clients.keys()) c.end();
          server.close(() => onShutdown());
          return;
        }
        if (pathname === '/api/refresh') {
          broadcast();
          return json(res, 200, { ok: true });
        }
        return json(res, 404, { error: 'not found' });
      }

      if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' });
      if (pathname === '/api/health') return json(res, 200, { ok: true, app: 'rosary-turn', version: VERSION, clients: clients.size });
      if (pathname === '/api/state') return json(res, 200, current());
      if (pathname === '/api/surface') {
        // Long poll: answer as soon as the state is newer than `since` (or after 25 s).
        const since = Number(new URL(req.url, url).searchParams.get('since')) || 0;
          // The counter restarts with the server; an older host may be ahead of it.
          if (surfaceState.seq !== since) return json(res, 200, surfaceState);
        let done = false;
        const reply = () => {
          if (done) return;
          done = true;
          surfaceWaiters.delete(reply);
          clearTimeout(timer);
          json(res, 200, surfaceState);
        };
        const timer = setTimeout(reply, 25_000);
        surfaceWaiters.add(reply);
        req.on('close', () => { done = true; surfaceWaiters.delete(reply); clearTimeout(timer); });
        return;
      }
      if (pathname === '/api/events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-store',
          connection: 'keep-alive',
        });
        res.write(`data: ${JSON.stringify(current())}\n\n`);
        const kind = new URL(req.url, url).searchParams.get('surface') === 'notch' ? 'notch' : 'window';
        clients.set(res, kind);
        if (kind === 'window' && Date.now() - lastOpen < 20_000) setTimeout(() => fitNewWindow().catch(logError), 300);
        req.on('close', () => {
          clients.delete(res);
          if (clients.size === 0) floating = false; // no reader left, so no card either
          lastActivity = Date.now();
        });
        return;
      }

      // Static files
      const prefix = '/';
      const base = STATIC[prefix];
      const rel = PAGE_ALIASES[pathname] ?? decodeURIComponent(pathname.slice(prefix.length));
      const file = normalize(join(base, rel));
      const relFile = relative(base, file);
      if (relFile.startsWith('..') || isAbsolute(relFile) || !MIME[extname(file)]) return json(res, 404, { error: 'not found' });
      const bytes = await readFile(file);
      res.writeHead(200, { 'content-type': MIME[extname(file)], 'cache-control': 'no-cache' });
      res.end(bytes);
    } catch (err) {
      if (err.code === 'ENOENT') return json(res, 404, { error: 'not found' });
      logError(err);
      json(res, 500, { error: 'internal error' });
    }
  });

  // Keep SSE connections alive through proxies/sleep.
  const heartbeat = setInterval(() => {
    for (const res of clients.keys()) res.write(': ping\n\n');
    if (idleExit && clients.size === 0 && Date.now() - lastActivity > IDLE_EXIT_MS) server.close(() => process.exit(0));
  }, 25_000);
  heartbeat.unref();

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      port = server.address().port;
      url = `http://127.0.0.1:${port}/`;
      resolve({ server, url, clients, close: () => { clearInterval(heartbeat); for (const c of clients.keys()) c.end(); for (const w of surfaceWaiters) w(); server.close(); } });
    });
  });
}
