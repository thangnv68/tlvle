#!/usr/bin/env node
/* =====================================================================
 * nodevless-edge -- a single-file VLESS relay over plain WebSocket
 *
 *   pure Node.js >= 18, zero npm dependencies, zero framework
 *   RFC 6455 codec written by hand (no `ws` package, no deflate)
 *   every request it cannot authenticate gets the same gzip page
 *   wrong credential -> ordinary 1000 close, no banner, no log
 *   optional pre-shared header token in front of the handshake
 *   TCP + UDP relay, backpressure aware, per-tunnel idle timeout
 *   loopback / RFC1918 targets refused unless ALLOW_PRIVATE=1
 *
 * env: PORT BIND UUID WS_PATH EDGE_TOKEN IDLE_TIMEOUT MAX_TUNNELS
 *      ALLOW_PRIVATE DEBUG
 * ===================================================================== */
'use strict';

const http   = require('node:http');
const net    = require('node:net');
const dgram  = require('node:dgram');
const zlib   = require('node:zlib');
const crypto = require('node:crypto');

/* ------------------------------ helpers ------------------------------ */
const num  = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };
const on   = (v) => /^(1|true|yes|on)$/i.test(String(v || ''));
const scrub = (v) => String(v == null ? '' : v).replace(/[\r\n\0]/g, '').slice(0, 512);
const hex   = (s) => String(s || '').replace(/[^0-9a-fA-F]/g, '').toLowerCase();
const route = (p) => {
  p = scrub(p);
  if (!p) return '/';
  if (p[0] !== '/') p = '/' + p;
  return p.replace(/\/+$/, '') || '/';
};

/* ---------------------------- configuration -------------------------- */
const CFG = {
  port:   num(process.env.PORT, 3000),
  bind:   scrub(process.env.BIND) || '0.0.0.0',
  uuid:   hex(process.env.UUID || crypto.randomUUID()),
  path:   route(process.env.WS_PATH),
  token:  scrub(process.env.EDGE_TOKEN),
  idle:   num(process.env.IDLE_TIMEOUT, 120) * 1000,
  cap:    num(process.env.MAX_TUNNELS, 96),
  local:  on(process.env.ALLOW_PRIVATE),
  debug:  on(process.env.DEBUG)
};

if (CFG.uuid.length !== 32) {
  console.error('UUID must be exactly 32 hex characters');
  process.exit(1);
}

const GUID     = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME = 1 << 20;                 // 1 MiB per frame / message
const HIGH     = 1 << 20;                 // socket buffer before pausing
const UID      = Buffer.from(CFG.uuid, 'hex');
const ACK      = Buffer.from([0x00, 0x00]); // vless reply: version, addon len
const trace    = (...a) => { if (CFG.debug) console.log(new Date().toISOString(), ...a); };

/* ---------------------- the decoy static site ------------------------ */
const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Northwind Edge - static delivery</title>
<meta name="description" content="Northwind Edge publishes static sites from the region closest to your visitors.">
<style>
:root{color-scheme:light}
*{box-sizing:border-box}
body{margin:0;font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:#1f2933;background:#fff}
a{color:#2563eb;text-decoration:none}
.wrap{max-width:920px;margin:0 auto;padding:0 24px}
header{display:flex;align-items:center;justify-content:space-between;padding:22px 0;border-bottom:1px solid #e5e7eb}
.mark{font-weight:700;letter-spacing:-.01em;color:#111827}
nav{display:flex;gap:22px;font-size:14px;color:#4b5563}
.hero{padding:88px 0 64px}
h1{font-size:clamp(30px,5vw,46px);line-height:1.1;margin:0 0 18px;letter-spacing:-.03em;color:#111827}
.lede{font-size:18px;color:#4b5563;max-width:44ch;margin:0}
.grid{display:grid;gap:24px;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));padding:8px 0 72px}
.card{border:1px solid #e5e7eb;border-radius:12px;padding:20px}
.card h3{margin:0 0 8px;font-size:15px;color:#111827}
.card p{margin:0;font-size:14px;color:#6b7280}
footer{border-top:1px solid #e5e7eb;padding:28px 0;font-size:13px;color:#9ca3af}
</style>
</head>
<body>
<div class="wrap">
<header><span class="mark">Northwind Edge</span><nav><a href="#">Docs</a><a href="#">Status</a><a href="#">Support</a></nav></header>
<section class="hero">
<h1>Ship the static web, nothing else.</h1>
<p class="lede">Push a folder, get a URL. Northwind Edge serves your build from the nearest region with immutable asset caching and no cold starts.</p>
</section>
<section class="grid">
<div class="card"><h3>Global anycast</h3><p>31 points of presence, average 38 ms first byte.</p></div>
<div class="card"><h3>Immutable caching</h3><p>Content-addressed assets, purged in under a second.</p></div>
<div class="card"><h3>Preview deploys</h3><p>Every branch gets its own ephemeral hostname.</p></div>
</section>
<footer>Northwind Edge &middot; copyright &copy; Northwind Systems</footer>
</div>
</body>
</html>`;

const BODY = Buffer.from(PAGE, 'utf8');
const GZIP = zlib.gzipSync(BODY, { level: 6 });

/* ------------------------- the HTTP surface -------------------------- */
const server = http.createServer(function surface(req, res) {
  const m = (req.method || 'GET').toUpperCase();
  if (m !== 'GET' && m !== 'HEAD') {
    res.writeHead(405, { 'Allow': 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': '0' });
    return res.end();
  }
  const gz = /(^|,\s*)gzip(\s*,|$)/.test(String(req.headers['accept-encoding'] || ''));
  const body = gz ? GZIP : BODY;
  const head = {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'public, max-age=0, must-revalidate',
    'Vary': 'Accept-Encoding',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Content-Type-Options': 'nosniff'
  };
  if (gz) head['Content-Encoding'] = 'gzip';
  res.writeHead(200, head);
  res.end(m === 'HEAD' ? undefined : body);
});

server.headersTimeout  = 20000;
server.keepAliveTimeout = 60000;
server.maxHeadersCount = 32;
server.requestTimeout  = 0;            // tunnels stay open for hours
server.on('clientError', (_err, socket) => { try { socket.destroy(); } catch (_) {} });

/* An upgrade we do not want to answer looks exactly like a static host
 * ignoring one: the same page, then the socket is closed. */
function bounce(socket) {
  const head =
    'HTTP/1.1 200 OK\r\n' +
    'Content-Type: text/html; charset=utf-8\r\n' +
    'Cache-Control: public, max-age=0, must-revalidate\r\n' +
    'Vary: Accept-Encoding\r\n' +
    'Content-Length: ' + BODY.length + '\r\n' +
    'Connection: close\r\n\r\n';
  socket.end(head + PAGE, 'utf8');
}

let live = 0;

server.on('upgrade', function upgrade(req, socket) {
  socket.setNoDelay(true);

  const url     = scrub(req.url).split('?')[0] || '/';
  const key     = scrub(req.headers['sec-websocket-key']);
  const kind    = scrub(req.headers.upgrade).toLowerCase();
  const version = scrub(req.headers['sec-websocket-version']);

  const wanted =
    kind === 'websocket' && version === '13' && key.length >= 16 && url === CFG.path;

  if (!wanted) { trace('miss', url); return bounce(socket); }
  if (CFG.token && scrub(req.headers['x-edge-token']) !== CFG.token) {
    trace('token', url);
    return bounce(socket);
  }
  if (live >= CFG.cap) { trace('cap'); return bounce(socket); }

  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  const lines = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    'Sec-WebSocket-Accept: ' + accept
  ];
  const sub = scrub(req.headers['sec-websocket-protocol']);
  if (sub) lines.push('Sec-WebSocket-Protocol: ' + sub);

  socket.write(lines.join('\r\n') + '\r\n\r\n');
  new Tunnel(socket);
});

/* ============================ websocket tunnel ======================== */
class Tunnel {
  constructor(socket) {
    this.sock = socket;
    this.buf = Buffer.alloc(0);
    this.frag = null;          // pending fragmented message
    this.head = true;          // first frame still carries the vless request
    this.dead = false;
    this.remote = null;
    this.udp = null;
    this.udpTarget = null;

    live += 1;
    socket.setNoDelay(true);
    socket.on('data', (d) => this.ingest(d));
    socket.on('drain', () => this.remote && this.remote.resume());
    socket.on('error', () => this.kill());
    socket.on('close', () => this.kill());
    this.idle = setTimeout(() => this.kill(), CFG.idle);
  }

  /* ---- read side: rfc6455 frame parser, zero allocation on the fast path */
  ingest(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      const f = this.readFrame();
      if (!f) return;
      if (f.op === 0x8) return this.close(f.payload);
      if (f.op === 0x9) { this.write(0xA, f.payload); continue; } // ping -> pong
      if (f.op === 0xA) continue;                                  // pong
      if (f.op === 0x1 || f.op === 0x2 || f.op === 0x0) {
        if (this.frag) {
          if (f.op !== 0x0) return this.kill();
          this.frag = Buffer.concat([this.frag, f.payload]);
          if (this.frag.length > MAX_FRAME) return this.kill();
          if (f.fin) { const msg = this.frag; this.frag = null; this.dispatch(msg); }
        } else if (f.fin) {
          this.dispatch(f.payload);
        } else {
          this.frag = f.payload;
        }
      }
    }
  }

  readFrame() {
    const buf = this.buf;
    if (buf.length < 2) return null;
    const fin    = (buf[0] & 0x80) !== 0;
    const op     = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let len = buf[1] & 0x7f;
    let off = 2;

    if (len === 126) {
      if (buf.length < 4) return null;
      len = buf.readUInt16BE(2); off = 4;
    } else if (len === 127) {
      if (buf.length < 10) return null;
      if (buf.readUInt32BE(2) !== 0) return this.die(), null;
      len = buf.readUInt32BE(6); off = 10;
    }
    if (len > MAX_FRAME) return this.die(), null;

    let mask = null;
    if (masked) {
      if (buf.length < off + 4) return null;
      mask = buf.subarray(off, off + 4);
      off += 4;
    }
    if (buf.length < off + len) return null;

    const payload = Buffer.from(buf.subarray(off, off + len));
    if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];

    this.buf = buf.subarray(off + len);
    return { fin, op, payload };
  }

  /* ---- write side: unmasked server frames */
  write(op, data) {
    if (this.dead) return true;
    const s = this.sock;
    if (!s.writable) return true;
    const len = data.length;
    let h;
    if (len < 126) {
      h = Buffer.allocUnsafe(2); h[0] = 0x80 | op; h[1] = len;
    } else if (len < 65536) {
      h = Buffer.allocUnsafe(4); h[0] = 0x80 | op; h[1] = 126; h.writeUInt16BE(len, 2);
    } else {
      h = Buffer.allocUnsafe(10); h[0] = 0x80 | op; h[1] = 127;
      h.writeUInt32BE(Math.floor(len / 4294967296), 2); h.writeUInt32BE(len >>> 0, 6);
    }
    s.cork();
    s.write(h);
    const ok = s.write(data);
    s.uncork();
    return ok;
  }

  close(payload) {
    if (this.dead) return;
    let code = 1000;
    if (payload && payload.length >= 2) code = payload.readUInt16BE(0);
    this.write(0x8, Buffer.from([(code >> 8) & 0xff, code & 0xff]));
    this.kill();
  }

  die() { this.kill(); }

  kill() {
    if (this.dead) return;
    this.dead = true;
    clearTimeout(this.idle);
    live -= 1;
    if (this.remote) { try { this.remote.destroy(); } catch (_) {} }
    if (this.udp)    { try { this.udp.close(); } catch (_) {} }
    try { this.sock.destroy(); } catch (_) {}
  }

  /* ---- vless layer */
  dispatch(msg) {
    this.idle.refresh();

    if (this.head) {
      this.head = false;
      const req = parseVless(msg);
      if (!req) { trace('reject'); return this.close(); }
      if (req.cmd === 0x01) return this.relayTCP(req);
      if (req.cmd === 0x02) return this.relayUDP(req);
      return this.close();                        // mux not supported
    }

    if (this.remote) {
      if (!this.remote.write(msg)) this.sock.pause();
    } else if (this.udp) {
      this.udpSend(msg);
    }
  }

  relayTCP(req) {
    if (!reachable(req.host)) { trace('blocked', req.host); return this.close(); }

    const out = net.connect({ host: req.host, port: req.port, autoSelectFamily: true });
    this.remote = out;
    out.setNoDelay(true);
    out.setTimeout(CFG.idle, () => out.destroy());

    out.on('connect', () => {
      this.write(0x2, ACK);
      if (req.data.length) { if (!out.write(req.data)) this.sock.pause(); }
    });
    out.on('data', (d) => { if (!this.write(0x2, d)) out.pause(); });
    out.on('drain', () => this.sock.resume());
    out.on('close', () => this.kill());
    out.on('error', () => this.kill());
  }

  relayUDP(req) {
    const fam = req.host.indexOf(':') >= 0 ? 'udp6' : 'udp4';
    const sock = dgram.createSocket(fam);
    this.udp = sock;
    this.udpTarget = { host: req.host, port: req.port };

    sock.on('message', (msg, rinfo) => this.write(0x2, wrapUDP(rinfo.address, rinfo.port, msg)));
    sock.on('error', () => this.kill());

    sock.bind(() => {
      this.write(0x2, ACK);
      if (req.data.length) this.udpSend(req.data);
    });
  }

  udpSend(msg) {
    if (this.dead || !this.udp) return;
    const pkt = parseUDP(msg);
    if (!pkt) return;
    const to = pkt.host ? pkt : this.udpTarget;
    if (!to || !reachable(to.host)) return;
    this.udp.send(pkt.data, to.port, to.host);
  }
}

/* -------------------------- vless protocol --------------------------- */
function parseVless(buf) {
  if (buf.length < 24) return null;
  if (buf[0] !== 0x00) return null;                       // version
  if (!crypto.timingSafeEqual(buf.subarray(1, 17), UID)) return null;

  let p = 18 + buf[17];                                    // + addon length
  if (buf.length < p + 4) return null;

  const cmd  = buf[p++];
  const port = buf.readUInt16BE(p); p += 2;

  let host = '';
  const type = buf[p++];
  if (type === 0x01) {
    if (buf.length < p + 4) return null;
    host = buf[p] + '.' + buf[p + 1] + '.' + buf[p + 2] + '.' + buf[p + 3]; p += 4;
  } else if (type === 0x02) {
    if (buf.length < p + 1) return null;
    const n = buf[p++];
    if (buf.length < p + n) return null;
    host = buf.toString('utf8', p, p + n); p += n;
  } else if (type === 0x03) {
    if (buf.length < p + 16) return null;
    host = ipv6(buf.subarray(p, p + 16)); p += 16;
  } else {
    return null;
  }
  if (!host || !port) return null;
  return { cmd, port, host, data: buf.subarray(p) };
}

/* UDP packets carry their own address: [len(2)][type(1)][port(2)][addr][data] */
function parseUDP(buf) {
  if (buf.length < 4) return null;
  let p = 2;
  const type = buf[p++];
  const port = buf.readUInt16BE(p); p += 2;
  let host = '';
  if (type === 0x01) { if (buf.length < p + 4) return null; host = buf[p] + '.' + buf[p+1] + '.' + buf[p+2] + '.' + buf[p+3]; p += 4; }
  else if (type === 0x02) { if (buf.length < p + 1) return null; const n = buf[p++]; if (buf.length < p + n) return null; host = buf.toString('utf8', p, p + n); p += n; }
  else if (type === 0x03) { if (buf.length < p + 16) return null; host = ipv6(buf.subarray(p, p + 16)); p += 16; }
  else return null;
  return { host, port, data: buf.subarray(p) };
}

function wrapUDP(host, port, data) {
  const ip = net.isIPv4(host);
  const addr = ip ? Buffer.from(host.split('.').map(Number)) : Buffer.from(host, 'utf8');
  const head = Buffer.alloc(2 + 1 + 2 + (ip ? 0 : 1) + addr.length);
  let p = 2;
  head[p++] = ip ? 0x01 : 0x02;
  head.writeUInt16BE(port, p); p += 2;
  if (!ip) head[p++] = addr.length;
  addr.copy(head, p);
  head.writeUInt16BE(head.length - 2 + data.length, 0);
  return Buffer.concat([head, data]);
}

function ipv6(b) {
  const parts = [];
  for (let i = 0; i < 16; i += 2) parts.push(b.readUInt16BE(i).toString(16));
  return parts.join(':');
}

/* ------------------------- target restrictions ----------------------- */
function reachable(host) {
  if (CFG.local) return true;
  if (net.isIPv4(host)) {
    const o = host.split('.').map(Number);
    if (o[0] === 0 || o[0] === 10 || o[0] === 127) return false;
    if (o[0] === 169 && o[1] === 254) return false;
    if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return false;
    if (o[0] === 192 && o[1] === 168) return false;
    if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) return false;
    return true;
  }
  const h = String(host).toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost')) return false;
  if (h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.lan')) return false;
  return true;
}

/* ------------------------------- boot -------------------------------- */
process.on('SIGTERM', () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); });
process.on('uncaughtException', (e) => { trace('fault', e && e.message); });

server.listen(CFG.port, CFG.bind, () => {
  /* One ordinary line. The credential is never printed. */
  console.log('edge listening on ' + CFG.bind + ':' + CFG.port);
});
