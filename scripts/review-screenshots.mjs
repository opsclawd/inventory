import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const REVIEW_PACK_DIR = path.join(ROOT_DIR, 'review-pack');

const VIEWPORT = { width: 390, height: 844 };

// Seeded Phase 1A identities from prisma/seed.ts
const SEED_CFO_USER_ID = '20000000-0000-4000-8000-000000000001';
const SEED_CANNABIS_ORG_ID = '10000000-0000-4000-8000-000000000002';

const SCREENS = [
  { route: '/login', label: 'Login (Unauthenticated)', auth: false },
  { route: '/', label: 'Brockville Workspace Hub', auth: true },
  { route: '/settings/security', label: 'Security & TOTP MFA (aal2)', auth: true },
  { route: '/admin/users', label: 'User & Role Admin', auth: true },
  { route: '/cannabis/facility', label: 'Edge Token Admin & Alert Feed', auth: true },
  { route: '/cannabis/propagation', label: 'Propagation (3-Tap Mother/Clone)', auth: true },
  { route: '/cannabis/production', label: 'Production Runs (M:N)', auth: true },
  { route: '/cannabis/destruction', label: '3-Stream Destruction', auth: true },
  { route: '/cannabis/compliance', label: 'Compliance (CTLS / B300 / CoA)', auth: true },
  { route: '/cannabis/scoreboard', label: 'Buyout Scoreboard & Lot Spec Sheet', auth: true },
  { route: '/cannabis/orders', label: 'Bulk B2B Wholesale Orders & A/R', auth: true },
  { route: '/expenses', label: 'Shared Expenses & R2 Receipts', auth: true },
];

function base64Url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function createSignedJwt(payload, privateKey, kid) {
  const header = { alg: 'RS256', typ: 'JWT', kid };
  const encodedHeader = base64Url(JSON.stringify(header));
  const encodedPayload = base64Url(JSON.stringify(payload));
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(signingInput), privateKey);
  return `${signingInput}.${base64Url(signature)}`;
}

/**
 * Starts a local mock Supabase Auth HTTP server (RS256 JWKS + /auth/v1/user + /auth/v1/factors)
 * so production `next start` exercises the real @supabase/ssr cookie + JWT verification flow
 * with zero external cloud credentials required.
 */
async function startMockSupabaseAuthServer() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  const kid = 'review-rs256-key-1';
  const publicJwk = {
    ...publicKey.export({ format: 'jwk' }),
    kid,
    use: 'sig',
    alg: 'RS256',
  };

  let baseUrl = '';
  let currentJwt = '';

  const mockUser = {
    id: SEED_CFO_USER_ID,
    aud: 'authenticated',
    role: 'authenticated',
    email: 'cfo@salvage-export.local',
    email_confirmed_at: '2026-11-01T12:00:00.000Z',
    phone: '',
    app_metadata: { provider: 'email', providers: ['email'] },
    user_metadata: { full_name: 'Architect CFO' },
    factors: [
      {
        id: '00000000-0000-4000-8000-00000000f001',
        friendly_name: 'Primary Authenticator',
        factor_type: 'totp',
        status: 'verified',
        created_at: '2026-11-01T12:00:00.000Z',
        updated_at: '2026-11-01T12:00:00.000Z',
      },
    ],
    created_at: '2026-11-01T12:00:00.000Z',
    updated_at: '2026-11-01T12:00:00.000Z',
  };

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const corsHeaders = {
      'Access-Control-Allow-Origin': req.headers.origin ?? '*',
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info, x-supabase-api-version',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Content-Type': 'application/json',
    };

    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    if (reqUrl.pathname === '/auth/v1/.well-known/jwks.json') {
      res.writeHead(200, corsHeaders);
      res.end(JSON.stringify({ keys: [publicJwk] }));
      return;
    }

    if (reqUrl.pathname === '/auth/v1/user') {
      const authHeader = req.headers.authorization ?? '';
      if (!authHeader.startsWith('Bearer ')) {
        res.writeHead(401, corsHeaders);
        res.end(JSON.stringify({ error: 'unauthorized', message: 'Missing bearer token' }));
        return;
      }
      res.writeHead(200, corsHeaders);
      res.end(JSON.stringify(mockUser));
      return;
    }

    if (reqUrl.pathname === '/auth/v1/factors') {
      res.writeHead(200, corsHeaders);
      res.end(JSON.stringify(mockUser.factors));
      return;
    }

    if (reqUrl.pathname === '/auth/v1/token') {
      res.writeHead(200, corsHeaders);
      res.end(
        JSON.stringify({
          access_token: currentJwt,
          token_type: 'bearer',
          expires_in: 3600,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          refresh_token: 'review-refresh-token',
          user: mockUser,
        }),
      );
      return;
    }

    res.writeHead(200, corsHeaders);
    res.end(JSON.stringify({ ok: true }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;

  const now = Math.floor(Date.now() / 1000);
  currentJwt = createSignedJwt(
    {
      iss: `${baseUrl}/auth/v1`,
      sub: SEED_CFO_USER_ID,
      aud: 'authenticated',
      exp: now + 3600,
      iat: now,
      email: mockUser.email,
      role: 'authenticated',
      aal: 'aal2',
      amr: [{ method: 'password', timestamp: now }, { method: 'totp', timestamp: now }],
      session_id: '00000000-0000-4000-8000-000000005e55',
    },
    privateKey,
    kid,
  );

  const sessionObj = {
    access_token: currentJwt,
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: now + 3600,
    refresh_token: 'review-refresh-token',
    user: mockUser,
  };

  return {
    baseUrl,
    sessionObj,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/**
 * Starts a local TCP bridge on 127.0.0.1:6543 -> 127.0.0.1:5432 if port 6543 is free,
 * so the strict port 6543 Supavisor runtime guard in src/infrastructure/db/prisma.ts stays untouched
 * when running against local PostgreSQL 16 (dev or GitHub Actions).
 */
async function startLocalPort6543Bridge(targetPort = 5432) {
  const server = net.createServer((clientSocket) => {
    const upstream = net.connect({ host: '127.0.0.1', port: targetPort });
    clientSocket.pipe(upstream);
    upstream.pipe(clientSocket);
    clientSocket.on('error', () => upstream.destroy());
    upstream.on('error', () => clientSocket.destroy());
  });

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(6543, '127.0.0.1', resolve);
    });
    return {
      started: true,
      close: () => new Promise((resolve) => server.close(() => resolve())),
    };
  } catch (err) {
    if (err && err.code === 'EADDRINUSE') {
      return { started: false, close: async () => {} };
    }
    throw err;
  }
}

async function waitForHealth(baseUrl, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = 'unreachable';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      lastStatus = `${res.status}`;
      if (res.status === 200) {
        return;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/api/health (last status: ${lastStatus})`);
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildSlideshowHtml(slides) {
  const generatedAt = new Date().toISOString();
  const totalConsoleErrors = slides.reduce((acc, s) => acc + s.consoleErrors.length, 0);
  const totalPageErrors = slides.reduce((acc, s) => acc + s.pageErrors.length, 0);
  const totalOverflow = slides.filter((s) => s.hasHorizontalOverflow).length;

  const slidesJson = JSON.stringify(
    slides.map((s) => ({
      route: s.route,
      label: s.label,
      finalUrl: s.finalUrl,
      status: s.status,
      auth: s.auth,
      hasHorizontalOverflow: s.hasHorizontalOverflow,
      scrollWidth: s.scrollWidth,
      clientWidth: s.clientWidth,
      consoleErrors: s.consoleErrors,
      pageErrors: s.pageErrors,
      dataUri: s.dataUri,
    })),
  );

  const navCards = slides
    .map((s, idx) => {
      const errCount = s.consoleErrors.length + s.pageErrors.length;
      const badgeClass =
        errCount > 0 || (s.status !== 200 && s.status !== 0)
          ? 'badge-err'
          : s.hasHorizontalOverflow
            ? 'badge-warn'
            : 'badge-ok';
      return `<button class="thumb-btn" data-idx="${idx}" onclick="selectSlide(${idx})">
        <div class="thumb-title">${escapeHtml(s.label)}</div>
        <div class="thumb-route">${escapeHtml(s.route)}</div>
        <div class="thumb-badges">
          <span class="badge ${badgeClass}">HTTP ${s.status}</span>
          <span class="badge ${errCount > 0 ? 'badge-err' : 'badge-ok'}">${errCount} err</span>
          ${s.hasHorizontalOverflow ? '<span class="badge badge-warn">overflow</span>' : ''}
        </div>
      </button>`;
    })
    .join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Brockville ERP — Mobile UI Review Slideshow (${VIEWPORT.width}x${VIEWPORT.height})</title>
  <style>
    :root { --bg: #0f172a; --panel: #1e293b; --border: #334155; --text: #f8fafc; --muted: #94a3b8; --ok: #16a34a; --warn: #d97706; --err: #dc2626; --accent: #38bdf8; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); display: grid; grid-template-columns: 300px 1fr; min-height: 100vh; }
    aside { background: var(--panel); border-right: 1px solid var(--border); padding: 16px; overflow-y: auto; max-height: 100vh; position: sticky; top: 0; }
    main { padding: 20px 28px; overflow-y: auto; }
    h1 { font-size: 16px; margin: 0 0 8px; }
    .meta { font-size: 12px; color: var(--muted); margin-bottom: 14px; line-height: 1.5; }
    .summary-bar { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 16px; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; background: #334155; color: #e2e8f0; }
    .badge-ok { background: rgba(22,163,74,.2); color: #86efac; }
    .badge-warn { background: rgba(217,119,6,.25); color: #fcd34d; }
    .badge-err { background: rgba(220,38,38,.25); color: #fca5a5; }
    .thumb-btn { width: 100%; text-align: left; background: transparent; border: 1px solid var(--border); border-radius: 8px; padding: 10px; margin-bottom: 8px; color: var(--text); cursor: pointer; }
    .thumb-btn.active { border-color: var(--accent); background: rgba(56,189,248,.12); }
    .thumb-title { font-size: 13px; font-weight: 600; }
    .thumb-route { font-size: 11px; color: var(--muted); font-family: monospace; margin: 2px 0 6px; }
    .thumb-badges { display: flex; gap: 6px; flex-wrap: wrap; }
    .toolbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 16px; padding-bottom: 12px; border-bottom: 1px solid var(--border); flex-wrap: wrap; }
    .nav-btns button { background: var(--panel); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 6px 12px; cursor: pointer; font-weight: 600; }
    .nav-btns button:hover { border-color: var(--accent); }
    .phone-frame { width: 414px; max-width: 100%; margin: 0 auto; background: #020617; border: 8px solid #334155; border-radius: 28px; overflow: hidden; box-shadow: 0 20px 50px rgba(0,0,0,.45); }
    .phone-frame img { display: block; width: 100%; height: auto; }
    .errors-box { margin: 0 auto 16px; max-width: 720px; background: rgba(220,38,38,.12); border: 1px solid rgba(220,38,38,.4); border-radius: 8px; padding: 10px 14px; font-size: 12px; }
    .errors-box pre { margin: 6px 0 0; white-space: pre-wrap; word-break: break-word; color: #fecaca; }
    @media (max-width: 820px) { body { grid-template-columns: 1fr; } aside { position: static; max-height: none; } }
  </style>
</head>
<body>
  <aside>
    <h1>Mobile UI Review Pack</h1>
    <div class="meta">
      Viewport: <strong>${VIEWPORT.width}x${VIEWPORT.height}</strong> (2x DPR)<br />
      Generated: ${escapeHtml(generatedAt)}
    </div>
    <div class="summary-bar">
      <span class="badge">${slides.length} screens</span>
      <span class="badge ${totalConsoleErrors === 0 ? 'badge-ok' : 'badge-err'}">${totalConsoleErrors} console err</span>
      <span class="badge ${totalPageErrors === 0 ? 'badge-ok' : 'badge-err'}">${totalPageErrors} page err</span>
      <span class="badge ${totalOverflow === 0 ? 'badge-ok' : 'badge-warn'}">${totalOverflow} overflow</span>
    </div>
    ${navCards}
  </aside>
  <main>
    <div class="toolbar">
      <div>
        <div id="slide-label" style="font-size:18px;font-weight:700;"></div>
        <div id="slide-meta" style="font-size:12px;color:var(--muted);font-family:monospace;margin-top:4px;"></div>
      </div>
      <div class="nav-btns">
        <button onclick="prevSlide()">← Prev</button>
        <button onclick="nextSlide()">Next →</button>
      </div>
    </div>
    <div id="slide-errors"></div>
    <div class="phone-frame">
      <img id="slide-img" alt="Mobile screen capture" />
    </div>
  </main>
  <script>
    const SLIDES = ${slidesJson};
    let current = 0;
    function render() {
      const s = SLIDES[current];
      document.getElementById('slide-label').textContent = (current + 1) + '/' + SLIDES.length + ' — ' + s.label;
      document.getElementById('slide-meta').textContent =
        s.route + ' → ' + s.finalUrl + ' | HTTP ' + s.status + ' | ${VIEWPORT.width}x${VIEWPORT.height} | ' +
        'consoleErr=' + s.consoleErrors.length + ' pageErr=' + s.pageErrors.length +
        (s.hasHorizontalOverflow ? ' | OVERFLOW (' + s.scrollWidth + 'px > ' + s.clientWidth + 'px)' : '');
      document.getElementById('slide-img').src = s.dataUri;
      const errEl = document.getElementById('slide-errors');
      const allErrs = [
        ...s.consoleErrors.map((e) => '[console.error] ' + e),
        ...s.pageErrors.map((e) => '[pageerror] ' + e),
      ];
      if (allErrs.length > 0) {
        errEl.innerHTML = '<div class="errors-box"><strong>Errors (' + allErrs.length + ')</strong><pre>' +
          allErrs.join('\\n').replace(/</g, '&lt;') + '</pre></div>';
      } else {
        errEl.innerHTML = '';
      }
      document.querySelectorAll('.thumb-btn').forEach((btn, idx) => {
        btn.classList.toggle('active', idx === current);
      });
    }
    function selectSlide(idx) { current = idx; render(); }
    function prevSlide() { current = (current - 1 + SLIDES.length) % SLIDES.length; render(); }
    function nextSlide() { current = (current + 1) % SLIDES.length; render(); }
    window.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight') nextSlide();
      if (e.key === 'ArrowLeft') prevSlide();
    });
    render();
  </script>
</body>
</html>`;
}

async function main() {
  await fs.mkdir(REVIEW_PACK_DIR, { recursive: true });

  const mockAuth = await startMockSupabaseAuthServer();
  const dbBridge = await startLocalPort6543Bridge(5432);

  const reviewDbUrl =
    process.env.REVIEW_DATABASE_URL ||
    'postgresql://erp_app_user:erp_app_test_pw@127.0.0.1:6543/salvage_erp_test?pgbouncer=true';
  const reviewDirectUrl =
    process.env.REVIEW_DIRECT_URL ||
    'postgresql://postgres:postgres@127.0.0.1:5432/salvage_erp_test';

  const appEnv = {
    ...process.env,
    NODE_ENV: 'production',
    DATABASE_URL: reviewDbUrl,
    DIRECT_URL: reviewDirectUrl,
    NEXT_PUBLIC_SUPABASE_URL: mockAuth.baseUrl,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'review-local-publishable-key',
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: 'review-local-publishable-key',
  };

  let nextProc = null;
  let browser = null;

  try {
    if (process.env.REVIEW_SKIP_BUILD !== '1') {
      console.log('[review:screenshots] Running production build (`pnpm build`)...');
      const buildRes = spawnSync('pnpm', ['build'], {
        cwd: ROOT_DIR,
        env: appEnv,
        stdio: 'inherit',
      });
      if (buildRes.status !== 0) {
        throw new Error(`Production build failed with exit code ${buildRes.status}`);
      }
    }

    const appPort = Number(process.env.REVIEW_PORT || 3199);
    const appBaseUrl = `http://127.0.0.1:${appPort}`;

    console.log(`[review:screenshots] Starting production Next.js server on ${appBaseUrl}...`);
    nextProc = spawn(
      'pnpm',
      ['exec', 'next', 'start', '--hostname', '127.0.0.1', '--port', String(appPort)],
      {
        cwd: ROOT_DIR,
        env: appEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    const serverLogs = [];
    nextProc.stdout.on('data', (chunk) => serverLogs.push(chunk.toString()));
    nextProc.stderr.on('data', (chunk) => serverLogs.push(chunk.toString()));

    await waitForHealth(appBaseUrl, 45000);
    console.log('[review:screenshots] Production server healthy; launching Playwright Chromium...');

    browser = await chromium.launch({ headless: true });

    // Build @supabase/ssr chunked auth cookie for 127.0.0.1
    const encodedSession = `base64-${base64Url(JSON.stringify(mockAuth.sessionObj))}`;
    const CHUNK_SIZE = 3180;
    const authCookies = [];
    if (encodedSession.length <= CHUNK_SIZE) {
      authCookies.push({
        name: 'sb-127-auth-token',
        value: encodedSession,
        domain: '127.0.0.1',
        path: '/',
        httpOnly: false,
        sameSite: 'Lax',
      });
    } else {
      for (let i = 0, idx = 0; i < encodedSession.length; i += CHUNK_SIZE, idx += 1) {
        authCookies.push({
          name: `sb-127-auth-token.${idx}`,
          value: encodedSession.slice(i, i + CHUNK_SIZE),
          domain: '127.0.0.1',
          path: '/',
          httpOnly: false,
          sameSite: 'Lax',
        });
      }
    }
    authCookies.push({
      name: 'inventory_active_organization',
      value: SEED_CANNABIS_ORG_ID,
      domain: '127.0.0.1',
      path: '/',
      httpOnly: false,
      sameSite: 'Lax',
    });

    const unauthContext = await browser.newContext({
      viewport: VIEWPORT,
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
    });
    const authContext = await browser.newContext({
      viewport: VIEWPORT,
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
    });
    await authContext.addCookies(authCookies);

    const slides = [];

    for (const screen of SCREENS) {
      const ctx = screen.auth ? authContext : unauthContext;
      const page = await ctx.newPage();
      const consoleErrors = [];
      const pageErrors = [];

      page.on('console', (msg) => {
        if (msg.type() === 'error') {
          consoleErrors.push(msg.text());
        }
      });
      page.on('pageerror', (err) => {
        pageErrors.push(err.message || String(err));
      });

      const targetUrl = `${appBaseUrl}${screen.route}`;
      let status = 0;
      try {
        const resp = await page.goto(targetUrl, {
          waitUntil: 'networkidle',
          timeout: 30000,
        });
        status = resp ? resp.status() : 0;
      } catch (navErr) {
        pageErrors.push(`Navigation error: ${navErr.message}`);
      }

      // Let any client hydration settle briefly
      await page.waitForTimeout(400);

      const layoutMetrics = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      const hasHorizontalOverflow = layoutMetrics.scrollWidth > layoutMetrics.clientWidth + 2;

      const pngBuffer = await page.screenshot({ fullPage: true, type: 'png' });
      const dataUri = `data:image/png;base64,${pngBuffer.toString('base64')}`;
      const finalUrl = page.url().replace(appBaseUrl, '');

      slides.push({
        route: screen.route,
        label: screen.label,
        auth: screen.auth,
        finalUrl,
        status,
        hasHorizontalOverflow,
        scrollWidth: layoutMetrics.scrollWidth,
        clientWidth: layoutMetrics.clientWidth,
        consoleErrors,
        pageErrors,
        dataUri,
      });

      console.log(
        `[review:screenshots] ${screen.route} -> ${finalUrl} | HTTP ${status} | consoleErr=${consoleErrors.length} | pageErr=${pageErrors.length}${
          hasHorizontalOverflow
            ? ` | OVERFLOW (${layoutMetrics.scrollWidth}px > ${layoutMetrics.clientWidth}px)`
            : ''
        }`,
      );

      await page.close();
    }

    await unauthContext.close();
    await authContext.close();

    const html = buildSlideshowHtml(slides);
    const outHtmlPath = path.join(REVIEW_PACK_DIR, 'ui-slideshow.html');
    await fs.writeFile(outHtmlPath, html, 'utf8');

    const summary = slides.map(({ dataUri: _omit, ...rest }) => rest);
    await fs.writeFile(
      path.join(REVIEW_PACK_DIR, 'screenshots-summary.json'),
      JSON.stringify(summary, null, 2),
      'utf8',
    );

    console.log(
      `[review:screenshots] Wrote review-pack/ui-slideshow.html (${slides.length} screens, ${(
        Buffer.byteLength(html, 'utf8') /
        1024
      ).toFixed(0)} KB).`,
    );
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (nextProc) {
      nextProc.kill('SIGTERM');
    }
    await dbBridge.close().catch(() => {});
    await mockAuth.close().catch(() => {});
  }
}

main().catch((err) => {
  console.error('[review:screenshots] Fatal error:', err);
  process.exit(1);
});
