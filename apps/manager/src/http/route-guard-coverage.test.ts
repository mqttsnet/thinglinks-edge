/**
 * Route guard coverage.
 *
 * `guard`'s required `need` makes every call declare a permission, but nothing proves that every
 * handler makes the call. This file closes that gap on the real assembly: `buildServer` with every
 * optional route module mounted, the route table read back from the router, and one request per
 * route without a session. Any answer other than 401/403 fails unless the route is listed below with
 * the reason it is reachable and what protects it instead. The lists must name registered routes, so
 * they can only change deliberately.
 *
 * Request shapes are chosen so the access check is what answers: params name an existing instance,
 * binding and alarm rule, and bodies are an empty JSON object.
 *
 * The Manager is one Fastify instance. Per-instance editor ports are plain Node listeners that forward
 * into the same router (editor-origin-server.ts), so they are swept separately through a real listener.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance, HTTPMethods, InjectOptions } from 'fastify';
import { openDb } from '../core/db.ts';
import { loadConfig } from '../core/config.ts';
import { AuthService } from '../core/auth/service.ts';
import { UserRepo } from '../core/auth/user-repo.ts';
import { can, isInstanceScoped, type Action } from '../core/auth/authz.ts';
import { deriveKey, encryptSecret } from '../core/auth/crypto.ts';
import { InstanceRepo } from '../core/instance/repo.ts';
import { EditorOrigins } from '../core/instance/editor-origins.ts';
import { ProxySessionRegistry } from '../core/instance/proxy-session-registry.ts';
import { NodeStore } from '../core/nodes/store.ts';
import { NodeCatalog } from '../core/nodes/catalog.ts';
import { buildServer, type ServerDeps } from './app.ts';
import { CSRF, SID } from './context.ts';
import { reserveEditorOriginListeners } from './editor-origin-listeners.fixtures.ts';

interface Exemption {
  /** `GET` also covers the HEAD route Fastify exposes for it (same handler). */
  method: string;
  /** Exact registered pattern. */
  path: string;
  reason: string;
  protectedBy: string;
}

/**
 * May answer a caller without a session with something other than 401/403. Exempt from every pass.
 */
const ANONYMOUS_REACHABLE: Exemption[] = [
  { method: 'GET', path: '/', reason: 'console SPA shell (index.html with injected base href)',
    protectedBy: 'static build output only; every API it calls is checked here (console.test.ts)' },
  { method: 'GET', path: '/*', reason: 'console static assets and SPA deep-link fallback',
    protectedBy: '@fastify/static over webRoot; unknown /api/* paths stay JSON 404 (console.ts, console.test.ts)' },
  { method: 'GET', path: '/healthz', reason: 'liveness probe for container HEALTHCHECK and outer proxies',
    protectedBy: 'constant {ok:true}, no data (app.ts)' },
  { method: 'GET', path: '/api/setup', reason: 'login page decides between sign-in and first-run claim',
    protectedBy: 'returns only needed/expiry flags (auth/setup.ts, setup.test.ts)' },
  { method: 'POST', path: '/api/setup', reason: 'first-run admin claim',
    protectedBy: '409 once any account exists; before that only with SETUP_INSTALL_TOKEN from every source, optionally within SETUP_WINDOW_MIN (auth/setup.ts, setup.test.ts)' },
  { method: 'POST', path: '/api/login', reason: 'password-to-session exchange',
    protectedBy: 'password check with per-source and per-account lockout and password gate (auth/service.ts, session.test.ts)' },
  { method: 'POST', path: '/api/login/2fa', reason: 'second-factor exchange for the one-time ticket from /api/login',
    protectedBy: 'TOTP or recovery code bound to an unexpired ticket (auth/service.ts verifySecondFactor)' },
  { method: 'POST', path: '/api/logout', reason: 'clears the caller\'s own cookies; 204 even without a session',
    protectedBy: 'only ends the session named by the caller\'s own cookie' },
  { method: 'GET', path: '/api/product', reason: 'branding the login page shows before sign-in',
    protectedBy: 'returns only the public product config (product.ts)' },
  { method: 'GET', path: '/api/mcp', reason: 'fixed 405: the MCP endpoint offers no SSE stream',
    protectedBy: 'no handler logic; POST /api/mcp is the endpoint and requires a bearer agent token' },
  { method: 'DELETE', path: '/api/mcp', reason: 'fixed 405: the MCP endpoint keeps no session to delete',
    protectedBy: 'no handler logic; POST /api/mcp requires a bearer agent token' },
  { method: 'GET', path: '/npm/-/catalogue.json', reason: 'palette catalogue read by Node-RED on the main listener',
    protectedBy: 'approved package metadata only; on editor-origin ports it needs a session plus editor unlock (editor-origin-catalogue.test.ts, editor sweep below)' },
  { method: 'GET', path: '/npm/*', reason: 'private npm registry that instance containers install from without credentials',
    protectedBy: 'read-only approved public packages, no secrets; writes need node:manage in nodes/catalog.ts (nodes/registry.ts header, registry.test.ts); editor-origin ports answer 404' },
  { method: 'GET', path: '/red/:id/sso', reason: 'main listener: the editor-origin gate redirects this legacy link to the console before the handler runs',
    protectedBy: 'redirect target is the console page; the handler guards instance:view, checked on the editor-origin listener below' },
  // ── KNOWN GAP ── routes found reachable without a session that should not be. Empty: none found.
];

/**
 * Refuse a caller without a session (checked in the anonymous pass), but their authorization is
 * not a `guard` role `need`. Exempt from the role passes only.
 */
const NOT_ROLE_GATED: Exemption[] = [
  // Machine credentials, not Manager sessions.
  { method: 'POST', path: '/api/mcp', reason: 'MCP endpoint for agents',
    protectedBy: 'bearer agent token, scoped by its creator\'s current role and grants (agents/mcp.ts, core/agent/tokens.ts resolveAccess; mcp.test.ts)' },
  { method: 'POST', path: '/api/device-ingress/:bindingId', reason: 'field-device HTTP ingress',
    protectedBy: 'per-binding HMAC signature, timestamp and nonce (edge/device-ingress.ts, device-ingress.test.ts, docs/guides/device-http-ingress.md)' },
  ...[
    '/api/edge/observers/challenge', '/api/edge/observers/activate', '/api/edge/observers/renew',
    '/api/edge/devices', '/api/edge/devices/:nodeId/status', '/api/edge/tags', '/api/edge/values', '/api/edge/uplink', '/api/edge/uplink/buffered',
  ].map((path) => ({ method: 'POST', path, reason: 'instance flow reports into the Manager',
    protectedBy: 'per-instance ingest bearer token (edge/ingest.ts authed; ingest-*.test.ts)' })),
  ...['/api/edge/command-bindings', '/api/edge/commands/next', '/api/edge/commands/:id/result'].map((path) => ({
    method: 'POST', path, reason: 'instance flow polls and answers cloud commands',
    protectedBy: 'per-instance ingest bearer token (edge/ingest-auth.ts via edge/commands.ts; commands.test.ts)' })),
  ...['/api/edge/protocol-diagnostics/:taskId/claim', '/api/edge/protocol-diagnostics/:taskId/result',
    '/api/edge/protocol-diagnostics/:taskId/sample-result'].map((path) => ({
    method: 'POST', path, reason: 'instance flow claims and reports protocol diagnostic tasks',
    protectedBy: 'per-instance ingest bearer token (edge/ingest-auth.ts via edge/protocol-diagnostics.ts)' })),
  // Session self-service: any signed-in account, whatever its role.
  { method: 'GET', path: '/api/me', reason: 'current session identity', protectedBy: 'session cookie (auth/session.ts)' },
  { method: 'POST', path: '/api/session/activity', reason: 'idle-timeout refresh', protectedBy: 'session cookie + CSRF (auth/session.ts)' },
  { method: 'POST', path: '/api/change-password', reason: 'own password change', protectedBy: 'session cookie + CSRF + old password (auth/session.ts)' },
  { method: 'GET', path: '/api/me/totp', reason: 'own two-factor status', protectedBy: 'session cookie (auth/settings.ts)' },
  { method: 'DELETE', path: '/api/me/totp', reason: 'own two-factor removal', protectedBy: 'session cookie + CSRF (auth/settings.ts, settings.test.ts)' },
  { method: 'POST', path: '/api/me/totp/setup', reason: 'own two-factor enrolment', protectedBy: 'session cookie + CSRF (auth/settings.ts)' },
  { method: 'POST', path: '/api/me/totp/confirm', reason: 'own two-factor enrolment', protectedBy: 'session cookie + CSRF (auth/settings.ts)' },
  { method: 'POST', path: '/api/me/totp/recovery-codes', reason: 'own recovery codes', protectedBy: 'session cookie + CSRF (auth/settings.ts)' },
  // Instance proxy without an instance segment.
  { method: 'GET', path: '/red', reason: 'proxy prefix with no instance id', protectedBy: '401 without a session, 404 with one: nothing to authorize or forward (instance/proxy.ts)' },
  ...['DELETE', 'PATCH', 'POST', 'PUT', 'OPTIONS'].map((method) => ({ method, path: '/red', reason: 'proxy prefix with no instance id',
    protectedBy: '401 without a session, 404 with one: nothing to authorize or forward (instance/proxy.ts)' })),
];

/** Routes the editor-origin gate admits on an instance's own port; everything else is its 404. */
const EDITOR_ORIGIN_ROUTES = [
  'GET /npm/-/catalogue.json', 'HEAD /npm/-/catalogue.json',
  'GET /red/:id/editor-entry', 'HEAD /red/:id/editor-entry', 'POST /red/:id/editor-handoff',
  'GET /red/:id/sso', 'HEAD /red/:id/sso',
  ...['DELETE', 'GET', 'HEAD', 'PATCH', 'POST', 'PUT', 'OPTIONS'].map((method) => `${method} /red/*`),
].sort();

const INSTANCE = 'line-a';
const BINDING = 'route-guard-binding';
const PROBE = 'route-guard-probe';
const NO_ROLE = 'no-role';
const CSRF_TOKEN = 'route-guard-csrf-token';
const PARAMS: Record<string, string> = { id: INSTANCE, instanceId: INSTANCE, bindingId: BINDING };
/** Handlers that validate their query before the guard. */
const QUERY: Record<string, string> = { '/api/field/history': `?instanceId=${INSTANCE}&nodeId=${PROBE}&tagId=${PROBE}` };

interface Route { method: HTTPMethods; path: string }
const key = (route: { method: string; path: string }) => `${route.method} ${route.path}`;
const shape = (path: string) => path.replace(/:[^/]+/g, ':');
const covers = (entry: Exemption, route: Route) =>
  entry.path === route.path && (entry.method === route.method || (entry.method === 'GET' && route.method === 'HEAD'));
const exemptIn = (list: Exemption[], route: Route) => list.find((entry) => covers(entry, route));
const denied = (status: number) => status === 401 || status === 403;

/** Parse the default `printRoutes()` tree back into one entry per method and full pattern. */
function routesFromTree(tree: string): Route[] {
  const routes: Route[] = [];
  const stack: string[] = [];
  for (const line of tree.split('\n')) {
    if (line.trim() === '') continue;
    // Constraint or metadata lines would need a richer parser; fail rather than skip routes.
    const match = /^((?:│ {3}| {4})*)(?:├── |└── )(\S+)(?: \(([A-Z, ]+)\))?$/.exec(line);
    if (!match) throw new Error(`Unrecognised printRoutes line: ${JSON.stringify(line)}`);
    stack.length = match[1]!.length / 4;
    // Differently named params sharing one node print as `:a|:b`; names do not affect matching.
    stack.push(match[2]!.split('|')[0]!);
    for (const method of match[3]?.split(', ') ?? []) routes.push({ method: method as HTTPMethods, path: stack.join('') });
  }
  return routes;
}

function sampleUrl(route: Route, listener: 'main' | 'editor'): string {
  let url = route.path.replace(/:([A-Za-z]+)/g, (_all, name: string) => PARAMS[name] ?? PROBE);
  if (url.endsWith('*')) {
    // The main listener's gate lets only flow endpoints (/red/<id>/api/*) through to the proxy;
    // editor paths reach it on the instance's own port.
    const tail = route.path !== '/red/*' ? PROBE : listener === 'main' ? `${INSTANCE}/api/${PROBE}` : `${INSTANCE}/${PROBE}`;
    url = url.slice(0, -1) + tail;
  }
  return url + (QUERY[route.path] ?? '');
}

const hasBody = (method: string) => !['GET', 'HEAD', 'OPTIONS'].includes(method);

/** The guard's 403 names the declared need: `权限不足：<need>[ 于实例 <id>]`. */
function needOf(body: string): Action | undefined {
  try {
    const error = (JSON.parse(body) as { error?: unknown }).error;
    return typeof error === 'string' ? /^权限不足：([a-z]+:[a-z]+)/.exec(error)?.[1] as Action | undefined : undefined;
  } catch { return undefined; }
}

interface Answer { status: number; body: string }

interface Fixture {
  app: FastifyInstance;
  routes: Route[];
  rootLevel: Route[];
  editorOrigin: string;
  upstreamHits: string[];
  main(route: Route, headers?: Record<string, string>): Promise<Answer>;
  editor(route: Route, headers?: Record<string, string>): Promise<Answer>;
  session(username: string): Promise<Record<string, string>>;
  close(): Promise<void>;
}

async function build(): Promise<Fixture> {
  const listeners = await reserveEditorOriginListeners(1);
  // Stand-in for every instance upstream: any request that reaches it is a proxy hit.
  const upstreamHits: string[] = [];
  const upstream: Server = createServer((req, res) => { upstreamHits.push(`${req.method} ${req.url}`); req.resume(); res.end('upstream'); });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamAddress = upstream.address();
  assert.ok(upstreamAddress && typeof upstreamAddress === 'object');
  const webRoot = mkdtempSync(join(tmpdir(), 'tle-route-guard-web-'));
  writeFileSync(join(webRoot, 'index.html'), '<!doctype html><html><head></head><body></body></html>');
  const storeRoot = mkdtempSync(join(tmpdir(), 'tle-route-guard-store-'));

  const config = loadConfig({ EXTERNAL_URL: 'http://127.0.0.1:19100',
    EDITOR_PORT_MIN: String(listeners.portRange.min), EDITOR_PORT_MAX: String(listeners.portRange.max) });
  const db = openDb(':memory:');
  const auth = new AuthService(db, deriveKey('route-guard-coverage', 'auth'));
  const passwords: Record<string, string> = { admin: 'route-guard-admin-fixture', viewer: 'route-guard-viewer-fixture', [NO_ROLE]: 'route-guard-no-role-fixture' };
  auth.createFirstAdmin('admin', passwords['admin']!);
  const users = new UserRepo(db);
  for (const username of ['viewer', NO_ROLE]) auth.changePassword(username, users.create(username, 'viewer', 'admin'), passwords[username]!);
  // An unknown role holds no actions (authz.ts actionsOf): a signed-in account the guard must refuse everywhere.
  db.prepare('UPDATE app_user SET role = ? WHERE username = ?').run('route-guard-no-role', NO_ROLE);
  const repo = new InstanceRepo(db, deriveKey('route-guard-coverage', 'instance'));
  repo.create({ id: INSTANCE, name: INSTANCE, imageTag: '5.0.4-24-minimal', memLimit: 512, cpuLimit: 0.5,
    adminRoot: `/red/${INSTANCE}/`, credSecret: 'route-guard-generation', notes: '' }, [],
  [{ username: 'admin', password: 'route-guard-editor-fixture', permissions: '*' }]);
  // An enabled binding, so device ingress answers with its signature check instead of 404.
  db.prepare(`INSERT INTO device_http_binding (id, instance_id, target_path, device_id, secret_enc, max_body_bytes, rate_limit_per_minute, flow_revision)
    VALUES (?, ?, ?, ?, ?, 1024, 60, ?)`).run(BINDING, INSTANCE, `/red/${INSTANCE}/api/device/data`, 'device-a',
    encryptSecret('route-guard-device-secret', repo.key), 'route-guard-revision');
  // Same derivation as createContext, so the app's EditorOrigins maps the reserved port to this instance.
  const editorOrigin = new EditorOrigins(db, { externalUrl: config.externalUrl, basePath: config.basePath,
    portRange: config.editorPortRange, allowedMainOrigins: config.allowedOrigins,
    generationFor: (id) => { const instance = repo.get(id); return instance ? createHash('sha256').update(instance.credSecret).digest('hex') : undefined; },
  }).origin(INSTANCE);

  // Services are reached only after an access check admits the caller; none of these passes gets that far.
  const unreached = {} as never;
  const closable = { close: async () => {} } as never;
  const app = buildServer({
    config, db, auth, repo,
    service: unreached, adminRuntime: unreached, operationGate: unreached, migrationService: unreached, platformPackages: unreached,
    proxySessions: new ProxySessionRegistry(),
    upstreamFor: () => `http://127.0.0.1:${upstreamAddress.port}`,
    webRoot,
    nodeStore: new NodeStore(storeRoot), nodeCatalog: new NodeCatalog(db),
    dataPolicy: unreached, agentTokens: unreached,
    alerts: closable, commandBridge: closable, protocolDiagnostics: closable,
    // Ack, suppress and baseline resolve the rule before choosing the guard's instance.
    pointAlarms: { rule: (id: string) => ({ id, instanceId: INSTANCE, kind: 'anomaly' }) } as never,
  } satisfies ServerDeps);
  // Sees routes registered inside plugins; root-level and prefix-slash routes are found only by the router dump.
  const announced: Route[] = [];
  app.addHook('onRoute', (options) => { for (const method of [options.method].flat()) announced.push({ method, path: options.url }); });
  await app.ready();
  await listeners.forwardTo(app);

  const tree = routesFromTree(app.printRoutes());
  const canonical = (route: Route) => announced.find((a) => a.method === route.method && shape(a.path) === shape(route.path))?.path;
  const routes = tree.map((route) => ({ method: route.method, path: canonical(route) ?? route.path }));
  for (const route of announced) {
    assert.ok(tree.some((r) => r.method === route.method && shape(r.path) === shape(route.path)), `router dump lost ${key(route)}`);
  }

  return {
    app, routes, editorOrigin, upstreamHits,
    rootLevel: routes.filter((route) => !announced.some((a) => key(a) === key(route))),
    main: async (route, headers = {}) => {
      const res = await app.inject({ method: route.method as NonNullable<InjectOptions['method']>, url: sampleUrl(route, 'main'),
        headers: { ...(hasBody(route.method) ? { 'content-type': 'application/json' } : {}), ...headers },
        ...(hasBody(route.method) ? { payload: '{}' } : {}) });
      return { status: res.statusCode, body: res.body };
    },
    editor: async (route, headers = {}) => {
      const res = await fetch(`${editorOrigin}${sampleUrl(route, 'editor')}`, { method: route.method, redirect: 'manual',
        headers: { origin: editorOrigin, ...(hasBody(route.method) ? { 'content-type': 'application/json' } : {}), ...headers },
        ...(hasBody(route.method) ? { body: '{}' } : {}) });
      return { status: res.status, body: await res.text() };
    },
    session: async (username) => {
      const login = await auth.login(username, passwords[username]!);
      assert.ok('sid' in login, `${username} must sign in without a second factor`);
      return { cookie: `${SID}=${login.sid}; ${CSRF}=${CSRF_TOKEN}`, 'x-csrf-token': CSRF_TOKEN };
    },
    close: async () => {
      await listeners.close();
      await app.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      db.close();
      rmSync(webRoot, { recursive: true, force: true });
      rmSync(storeRoot, { recursive: true, force: true });
    },
  };
}

let shared: Promise<Fixture> | undefined;
const fixture = () => (shared ??= build());
after(async () => { if (shared) await (await shared).close(); });

test('the router dump covers every announced route and names only registered routes', async (t) => {
  const { app, routes, rootLevel } = await fixture();
  assert.ok(routes.length > 200, `expected the full Manager route table, got ${routes.length}`);
  assert.equal(new Set(routes.map(key)).size, routes.length, 'each method and pattern appears once');
  assert.deepEqual(routes.filter((route) => !app.hasRoute({ method: route.method, url: route.path })).map(key), []);
  t.diagnostic(`routes: ${routes.length} (${routes.filter((r) => r.method !== 'HEAD').length} excluding HEAD); root-level: ${rootLevel.map(key).join(', ')}`);
});

test('exemption lists name registered routes only, once each', async () => {
  const { app, routes } = await fixture();
  const entries = [...ANONYMOUS_REACHABLE, ...NOT_ROLE_GATED];
  const stale = entries.filter((entry) => !app.hasRoute({ method: entry.method as HTTPMethods, url: entry.path })
    || !routes.some((route) => key(route) === key(entry)));
  assert.deepEqual(stale.map(key), [], 'remove exemptions for routes that no longer exist');
  assert.equal(new Set(entries.map(key)).size, entries.length, 'a route is listed at most once across both lists');
  assert.deepEqual(entries.filter((entry) => !entry.reason.trim() || !entry.protectedBy.trim()).map(key), []);
});

test('every route refuses a caller without a session on the Manager listener', async (t) => {
  const { routes, main, upstreamHits } = await fixture();
  const open: string[] = [];
  const unnecessary: string[] = [];
  for (const route of routes) {
    const answer = await main(route);
    const exempt = exemptIn(ANONYMOUS_REACHABLE, route);
    if (exempt) {
      if (exempt.method === route.method && denied(answer.status)) unnecessary.push(key(route));
      continue;
    }
    if (!denied(answer.status)) open.push(`${key(route)} -> ${answer.status} ${answer.body.slice(0, 160)}`);
  }
  assert.deepEqual(open, [], 'guard these routes, or list them in ANONYMOUS_REACHABLE with what protects them');
  assert.deepEqual(unnecessary, [], 'these routes refuse anonymous callers now: drop their ANONYMOUS_REACHABLE entries');
  assert.deepEqual(upstreamHits, [], 'no anonymous request may reach an instance');
  t.diagnostic(`anonymous: ${routes.length - routes.filter((r) => exemptIn(ANONYMOUS_REACHABLE, r)).length} refused, `
    + `${routes.filter((r) => exemptIn(ANONYMOUS_REACHABLE, r)).length} exempt`);
});

test('on an instance editor port every route is outside that origin or refuses a caller without a session', async (t) => {
  const { routes, editor, upstreamHits } = await fixture();
  const admitted: string[] = [];
  const violations: string[] = [];
  const gated = new Set<string>();
  // HEAD answers carry no body, so a HEAD 404 is the gate's only when the GET beside it was.
  const ordered = [...routes.filter((r) => r.method !== 'HEAD'), ...routes.filter((r) => r.method === 'HEAD')];
  for (const route of ordered) {
    const answer = await editor(route);
    if (answer.status === 404 && (route.method === 'HEAD' ? gated.has(route.path) : answer.body.includes('编辑器入口不存在'))) {
      gated.add(route.path);
      continue;
    }
    admitted.push(key(route));
    // Admitted means the gate matched host and origin, so the session check must be what answers.
    if (answer.status !== 401) violations.push(`${key(route)} -> ${answer.status} ${answer.body.slice(0, 160)}`);
  }
  assert.deepEqual(violations, []);
  assert.deepEqual(admitted.sort(), EDITOR_ORIGIN_ROUTES, 'the editor-origin gate admits exactly the documented routes');
  assert.deepEqual(upstreamHits, []);
  t.diagnostic(`editor port: ${admitted.length} admitted and refused, ${routes.length - admitted.length} answered by the gate's 404`);
});

test('a signed-in account without permissions is refused by every role-gated route, a viewer by each route needing more', async (t) => {
  const { routes, main, editor, session, upstreamHits } = await fixture();
  const roleGated = routes.filter((route) => !exemptIn(ANONYMOUS_REACHABLE, route) && !exemptIn(NOT_ROLE_GATED, route));
  const onEditor = routes.filter((route) => EDITOR_ORIGIN_ROUTES.includes(key(route)));
  const sweeps: Array<{ listener: 'main' | 'editor'; routes: Route[]; call: Fixture['main'] }> = [
    { listener: 'main', routes: roleGated, call: main },
    { listener: 'editor', routes: onEditor, call: editor },
  ];

  const noRole = await session(NO_ROLE);
  const needs = new Map<string, Action>();
  const reached: string[] = [];
  for (const sweep of sweeps) {
    for (const route of sweep.routes) {
      const answer = await sweep.call(route, noRole);
      if (answer.status !== 403) reached.push(`${sweep.listener} ${key(route)} -> ${answer.status} ${answer.body.slice(0, 160)}`);
      const need = needOf(answer.body);
      if (need) needs.set(`${sweep.listener} ${key(route)}`, need);
    }
  }
  assert.deepEqual(reached, [], 'a session without permissions got past these routes: call guard with the right need');

  // HEAD answers carry no body; they share the GET handler and its need.
  const needFor = (listener: string, route: Route) =>
    needs.get(`${listener} ${key(route)}`) ?? (route.method === 'HEAD' ? needs.get(`${listener} GET ${route.path}`) : undefined);
  const viewer = await session('viewer');
  let checked = 0;
  const allowed: string[] = [];
  for (const sweep of sweeps) {
    for (const route of sweep.routes) {
      const need = needFor(sweep.listener, route);
      // The viewer holds no instance grants, so every instance-scoped need is refused as well.
      if (!need || (can('viewer', need) && !isInstanceScoped(need))) continue;
      checked++;
      const answer = await sweep.call(route, viewer);
      if (answer.status !== 403 || (route.method !== 'HEAD' && needOf(answer.body) !== need)) {
        allowed.push(`${sweep.listener} ${key(route)} (${need}) -> ${answer.status} ${answer.body.slice(0, 160)}`);
      }
    }
  }
  assert.deepEqual(allowed, [], 'a viewer was not refused where its role lacks the need');
  assert.deepEqual(upstreamHits, []);
  const named = sweeps.flatMap((sweep) => sweep.routes.filter((route) => needFor(sweep.listener, route))).length;
  t.diagnostic(`role pass: ${roleGated.length} main + ${onEditor.length} editor routes refused the no-role session; `
    + `${named} named their need, ${checked} checked against the viewer`);
});
