// 지플랜 로컬 서버 — 이 PC(플레이오토 허용 IP)에서 플레이오토/쿠팡 등 IP 제한 API 를 호출하기 위한 서버
// 실행: node local-server.mjs  →  브라우저에서 http://localhost:8000 접속
// - 정적 파일(index.html 등)을 그대로 제공
// - /api/* 요청은 Vercel 과 같은 api/*.js 핸들러를 이 PC 에서 실행 → 외부 API 에는 이 PC 의 공인 IP 로 접속됨
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';

// 예상치 못한 오류로 서버 전체가 꺼지지 않도록 기록만 하고 계속 실행
process.on('uncaughtException', (e) => console.error('[uncaughtException]', e));
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8000);

// .env / .env.local 이 있으면 환경변수로 읽음 (없어도 플레이오토는 동작 — 키는 브라우저가 헤더로 보냄)
for (const f of ['.env', '.env.local']) {
  const p = path.join(ROOT, f);
  if (!fs.existsSync(p)) continue;
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}

// ── 사무실 PC 중계 (다른 PC/다른 IP 에서도 플레이오토·쿠팡 등 IP 제한 API 사용) ──
// cloudflared 무료 터널로 이 서버를 인터넷 주소(https://xxxx.trycloudflare.com)에 연결한다.
// 터널로 들어온 요청은 비밀 토큰(x-gplan-relay)이 맞고 아래 허용 경로일 때만 처리 — 화면/파일/다른 API 는 모두 차단.
// 주소·토큰은 이 PC 에서 GPLAN(localhost:8000)을 열면 로그인한 사용자 전용 클라우드 설정으로 공유된다.
const RELAY_ALLOW = /^\/api\/(playauto(\/.*)?|coupang-ads-spend|myip)$/;
const RELAY_TOKEN_FILE = path.join(ROOT, '.gplan-relay-token');
let RELAY_TOKEN = '';
try { RELAY_TOKEN = fs.readFileSync(RELAY_TOKEN_FILE, 'utf8').trim(); } catch (_) {}
if (!/^[a-f0-9]{48}$/.test(RELAY_TOKEN)) {
  RELAY_TOKEN = crypto.randomBytes(24).toString('hex');
  try { fs.writeFileSync(RELAY_TOKEN_FILE, RELAY_TOKEN); } catch (e) { console.error('[relay] 토큰 저장 실패', e); }
}
const relay = { url: '', ip: '', status: 'off', error: '' };
function startTunnel(attempt = 0) {
  const exe = path.join(ROOT, 'cloudflared.exe');
  if (!fs.existsSync(exe)) { relay.status = 'off'; relay.error = 'cloudflared.exe 없음'; return; }
  relay.status = 'starting'; relay.url = '';
  const cp = spawn(exe, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${PORT}`], { windowsHide: true });
  const onData = (buf) => {
    const m = String(buf).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
    if (m && relay.url !== m[0]) { relay.url = m[0]; relay.status = 'on'; relay.error = ''; console.log('  사무실 PC 중계 주소: ' + relay.url); }
  };
  cp.stdout.on('data', onData); cp.stderr.on('data', onData);
  cp.on('error', (e) => { relay.error = String(e.message || e); });
  cp.on('exit', (code) => {
    relay.status = 'restarting'; relay.url = '';
    const wait = Math.min(60000, 5000 * Math.pow(2, attempt));
    console.log(`  [relay] 터널 종료(code ${code}) — ${wait / 1000}초 후 다시 연결`);
    setTimeout(() => startTunnel(Math.min(attempt + 1, 4)), wait);
  });
  // 오래 정상 동작하면 재시도 대기시간 초기화
  setTimeout(() => { if (relay.status === 'on') attempt = 0; }, 120000);
  process.on('exit', () => { try { cp.kill(); } catch (_) {} });
}
// 이 PC 안에서 온 요청인지 (터널을 거친 요청은 cf-connecting-ip / trycloudflare 호스트가 붙음)
function isLocalReq(req) {
  const host = String(req.headers.host || '');
  return !req.headers['cf-connecting-ip'] && /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
}
function relayGate(req, res, url) {
  const origin = req.headers.origin;
  res.setHeader('Access-Control-Allow-Origin', origin || '*');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, x-pa-key, x-pa-auth, x-gplan-relay, x-coupang-access-key, x-coupang-secret-key, x-coupang-vendor-id');
  res.setHeader('Access-Control-Max-Age', '600');
  if (req.method === 'OPTIONS') { res.statusCode = 204; res.end(); return false; }
  const tok = String(req.headers['x-gplan-relay'] || '');
  const ok = tok.length === RELAY_TOKEN.length && crypto.timingSafeEqual(Buffer.from(tok), Buffer.from(RELAY_TOKEN));
  if (!ok) { decorateRes(res).status(403).json({ error: 'relay token mismatch', relay: true }); return false; }
  if (!RELAY_ALLOW.test(url.pathname)) { decorateRes(res).status(404).json({ error: 'not allowed via relay', relay: true }); return false; }
  return true;
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.webp': 'image/webp', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
};

const handlerCache = new Map();
async function loadHandler(file) {
  // 파일이 바뀌면 재시작 없이 새 코드로 — 수정시각을 캐시 키와 import 쿼리에 붙임
  const key = file + '?v=' + fs.statSync(file).mtimeMs;
  if (!handlerCache.has(key)) {
    const mod = await import(pathToFileURL(file).href + '?v=' + fs.statSync(file).mtimeMs);
    handlerCache.set(key, mod.default || mod);
  }
  return handlerCache.get(key);
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}

// Vercel 스타일 res 헬퍼
function decorateRes(res) {
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (obj) => {
    if (!res.getHeader('Content-Type')) res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(obj));
    return res;
  };
  res.send = (body) => {
    if (body !== null && typeof body === 'object' && !Buffer.isBuffer(body)) return res.json(body);
    res.end(body);
    return res;
  };
  return res;
}

async function handleApi(req, res, url) {
  const rel = url.pathname.replace(/^\/api\//, '');
  const query = {};
  for (const [k, v] of url.searchParams) {
    if (k in query) query[k] = [].concat(query[k], v); else query[k] = v;
  }

  let file;
  if (rel === 'playauto' || rel.startsWith('playauto/')) {
    file = path.join(ROOT, 'api', 'playauto', '[...path].js');
    query.path = rel.split('/').slice(1).filter(Boolean).map(decodeURIComponent);
  } else {
    const safe = rel.replace(/\.js$/, '');
    if (!/^[A-Za-z0-9_\-/]+$/.test(safe)) return decorateRes(res).status(400).json({ error: 'bad api path' });
    file = path.join(ROOT, 'api', safe + '.js');
    // 지플랜 api 에 없으면 클릭나라 사이트 api 에서 찾음 (예: /api/sheet → clicknara-site/api/sheet.js)
    if (!fs.existsSync(file)) {
      const alt = path.join(ROOT, 'clicknara-site', 'api', safe + '.js');
      if (fs.existsSync(alt)) file = alt;
    }
  }
  if (!fs.existsSync(file)) return decorateRes(res).status(404).json({ error: 'api not found: ' + rel });

  const raw = (req.method === 'GET' || req.method === 'HEAD') ? '' : await readBody(req);
  let body = raw || undefined;
  if (raw && /json/i.test(req.headers['content-type'] || '')) { try { body = JSON.parse(raw); } catch (_) {} }
  req.query = query;
  req.body = body;

  try {
    const handler = await loadHandler(file);
    await handler(req, decorateRes(res));
  } catch (e) {
    console.error('[api error]', rel, e);
    if (!res.headersSent) decorateRes(res).status(500).json({ error: String(e && e.message || e) });
  }
}

function serveStatic(req, res, url) {
  let p = decodeURIComponent(url.pathname);
  if (p.endsWith('/')) p += 'index.html';
  const file = path.normalize(path.join(ROOT, p));
  if (!file.startsWith(ROOT) || /[\\/]\./.test(file.slice(ROOT.length))) { res.statusCode = 403; return res.end('forbidden'); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.statusCode = 404; return res.end('not found'); }
    res.setHeader('Content-Type', MIME[path.extname(file).toLowerCase()] || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-cache');
    fs.createReadStream(file).pipe(res);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (!isLocalReq(req)) {
    // 터널(인터넷)로 들어온 요청 — 토큰 + 허용 경로만 통과
    if (!relayGate(req, res, url)) return;
    return handleApi(req, res, url);
  }
  if (url.pathname === '/api/relay-info') {
    return decorateRes(res).json({ url: relay.url, token: relay.url ? RELAY_TOKEN : '', ip: relay.ip, status: relay.status, error: relay.error });
  }
  if (url.pathname.startsWith('/api/')) return handleApi(req, res, url);
  serveStatic(req, res, url);
});
// 이미 다른 창에서 서버가 켜져 있으면(자동 실행 + bat 더블클릭 등) 조용히 종료
server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    console.log(`\n  지플랜 로컬 서버가 이미 실행 중입니다 → http://localhost:${PORT}\n`);
    process.exit(0);
  }
  console.error('[server error]', e);
});
server.listen(PORT, '127.0.0.1', async () => {
  let ip = '';
  try { ip = (await (await fetch('https://api.ipify.org?format=json')).json()).ip; } catch (_) {}
  relay.ip = ip;
  startTunnel();
  console.log(`\n  지플랜 로컬 서버 실행 중 →  http://localhost:${PORT}`);
  console.log(`  이 PC 공인 IP: ${ip || '(확인 실패)'}  ← 플레이오토(·쿠팡) 허용 IP 목록에 있어야 중계 PC로 쓸 수 있습니다`);
  console.log('  이 창을 닫으면 서버가 꺼집니다.\n');
});
