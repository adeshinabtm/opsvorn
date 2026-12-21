// Shared fixtures for the code security tests: vulnerable and safe samples per rule, and secrets.
// Every secret is assembled at runtime from a seeded generator so no credential-shaped literal is
// ever committed (push protection) and the tests stay deterministic.
import { withTokenChecksum } from '../src/security/code/secrets';

const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const DIGITS = '0123456789';
export const ALNUM = UPPER + LOWER + DIGITS;
const HEX = '0123456789abcdef';
const B64 = `${ALNUM}+/`;
const URLSAFE = `${ALNUM}_-`;

/** Seeded pseudo-random strings (xorshift32): stable across runs, high entropy within a value. */
export function makeRand(seed = 1) {
  let x = (seed * 2654435761) >>> 0 || 1;
  const next = () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x;
  };
  return (len: number, alphabet = ALNUM): string => {
    let s = '';
    while (s.length < len) s += alphabet[next() % alphabet.length];
    return s;
  };
}

const b64url = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

export interface SecretSample {
  /** Detector id expected to report the value. */
  detector: string;
  /** File the sample is placed in. */
  path: string;
  /** File text containing the secret. */
  text: string;
  /** The raw value (only used to assert that it never leaks). */
  value: string;
  severity?: string;
}

/** One true positive per detector. */
export function secretSamples(seed = 7): SecretSample[] {
  const r = makeRand(seed);
  const uuid = () => `${r(8, HEX)}-${r(4, HEX)}-${r(4, HEX)}-${r(4, HEX)}-${r(12, HEX)}`;
  const out: SecretSample[] = [];
  const add = (detector: string, value: string, line: (v: string) => string, extra: Partial<SecretSample> = {}) =>
    out.push({ detector, path: extra.path ?? `src/config/${detector}.js`, text: `// settings\n${line(value)}\nmodule.exports = {};\n`, value, ...extra });
  const assign = (name: string) => (v: string) => `const ${name} = "${v}";`;

  add('aws-access-key-id', `AKIA${r(16, UPPER + DIGITS)}`, assign('accessKeyId'));
  add('aws-secret-access-key', r(40, B64), (v) => `const aws_secret_access_key = "${v}";`);
  add('aws-session-token', r(120, B64), (v) => `const aws_session_token = "${v}";`);
  for (const [id, prefix] of [
    ['github-pat', 'ghp_'],
    ['github-oauth-token', 'gho_'],
    ['github-user-token', 'ghu_'],
    ['github-app-token', 'ghs_'],
    ['github-refresh-token', 'ghr_'],
    ['npm-token', 'npm_'],
  ] as const) {
    add(id, withTokenChecksum(prefix, r(30)), assign('token'));
  }
  add('github-fine-grained-pat', `github_pat_${r(22)}_${r(59)}`, assign('ghToken'));
  add('gitlab-pat', `glpat-${r(20)}`, assign('gitlabToken'));
  add('gitlab-trigger-token', `glptt-${r(40, HEX)}`, assign('trigger'));
  add('gitlab-runner-token', `glrt-${r(24)}`, assign('runner'));
  add('slack-bot-token', `xoxb-${r(11, DIGITS)}-${r(12, DIGITS)}-${r(24)}`, assign('slackBot'));
  add('slack-user-token', `xoxp-${r(11, DIGITS)}-${r(11, DIGITS)}-${r(12, DIGITS)}-${r(32)}`, assign('slackUser'));
  add('slack-app-token', `xapp-1-${r(10, UPPER + DIGITS)}-${r(13, DIGITS)}-${r(64, HEX)}`, assign('slackApp'));
  add('slack-webhook', `T${r(9, UPPER + DIGITS)}/B${r(9, UPPER + DIGITS)}/${r(24)}`, (v) => `const hook = "https://hooks.slack.com/services/${v}";`);
  add('discord-bot-token', `M${r(23)}.${r(6)}.${r(27)}`, assign('discordToken'));
  add('discord-webhook', r(68, URLSAFE), (v) => `const hook = "https://discord.com/api/webhooks/${r(18, DIGITS)}/${v}";`);
  add('teams-webhook', `${uuid()}@${uuid()}/IncomingWebhook/${r(32, HEX)}/${uuid()}`, (v) => `const hook = "https://acme.webhook.office.com/webhookb2/${v}";`);
  add('telegram-bot-token', `${r(10, DIGITS)}:AA${r(33)}`, assign('telegramBot'));
  add('stripe-secret-key', `sk_${'live'}_${r(24)}`, assign('stripe'), { severity: 'critical' });
  add('stripe-restricted-key', `rk_${'live'}_${r(24)}`, assign('stripeRestricted'));
  add('stripe-webhook-secret', `whsec_${r(32)}`, assign('endpoint'));
  add('square-access-token', `EAAA${r(60)}`, assign('square'));
  add('square-oauth-secret', `sq0csp-${r(43)}`, assign('squareOauth'));
  add('braintree-token', `access_token$production$${r(16, LOWER + DIGITS)}$${r(32, HEX)}`, assign('braintree'));
  add('shopify-token', `shpat_${r(32, HEX)}`, assign('shopify'));
  add('google-api-key', `AIza${r(35)}`, assign('maps'));
  add('gcp-service-account', r(40, HEX), (v) => `{"type": "service_account", "private_key_id": "${v}"}`, { path: 'deploy/service-account.json' });
  add('google-oauth-secret', `GOCSPX-${r(28)}`, assign('oauthClient'));
  add('google-oauth-token', `ya29.${r(48)}`, assign('bearer'));
  add('firebase-server-key', `AAAA${r(7)}:${r(140)}`, assign('fcm'));
  add('azure-storage-key', `${r(86, B64)}==`, (v) => `const conn = "DefaultEndpointsProtocol=https;AccountName=acme;AccountKey=${v};EndpointSuffix=core.windows.net";`);
  add('azure-sas-token', `${r(44)}%3D`, (v) => `const blob = "https://acme.blob.core.windows.net/c/a.txt?sv=2022-11-02&ss=b&sp=r&se=2030-01-01&sig=${v}";`);
  add('azure-ad-client-secret', `${r(3)}8Q~${r(34)}`, assign('clientCredential'));
  add('azure-shared-access-key', `${r(43, B64)}=`, (v) => `const bus = "Endpoint=sb://acme.servicebus.windows.net/;SharedAccessKeyName=Root;SharedAccessKey=${v}";`);
  {
    const kind = 'RSA PRIVATE KEY';
    const body = Array.from({ length: 6 }, () => r(64, B64)).join('\n');
    const pem = `-----BEGIN ${kind}-----\n${body}\n-----END ${kind}-----`;
    out.push({ detector: 'private-key', path: 'deploy/id_rsa.pem', text: `${pem}\n`, value: body.replace(/\s+/g, '') });
  }
  add('pypi-token', `pypi-AgEIcHlwaS5vcmc${r(60)}`, assign('pypi'));
  add('rubygems-key', `rubygems_${r(48, HEX)}`, assign('gems'));
  add('nuget-key', `oy2${r(43, LOWER + DIGITS)}`, assign('nuget'));
  add('docker-hub-token', `dckr_pat_${r(27)}`, assign('docker'));
  add('openai-api-key', `sk-proj-${r(20)}T3BlbkFJ${r(20)}`, assign('openai'));
  add('anthropic-api-key', `sk-ant-api03-${r(90)}`, assign('anthropic'));
  add('huggingface-token', `hf_${r(34, UPPER + LOWER)}`, assign('hf'));
  add('twilio-api-key', `SK${r(32, HEX)}`, (v) => `const twilioApiKeySid = "${v}";`);
  add('twilio-auth-token', r(32, HEX), (v) => `const twilio_auth_token = "${v}";`);
  add('sendgrid-api-key', `SG.${r(22)}.${r(43)}`, assign('sendgrid'));
  add('mailgun-api-key', `key-${r(32, HEX)}`, assign('mailgun'));
  add('mailchimp-api-key', `${r(32, HEX)}-us14`, assign('mailchimp'));
  add('datadog-api-key', r(32, HEX), (v) => `const dd_api_key = "${v}";`);
  add('newrelic-key', `NRAK-${r(27, UPPER + DIGITS)}`, assign('newrelic'));
  add('sentry-token', `sntryu_${r(64, HEX)}`, assign('sentry'));
  add('grafana-token', `glsa_${r(32)}_${r(8, HEX)}`, assign('grafana'));
  add('pagerduty-api-key', r(20), (v) => `const pagerduty_api_key = "${v}";`);
  add('heroku-api-key', uuid(), (v) => `const HEROKU_API_KEY = "${v}";`);
  add('digitalocean-token', `dop_v1_${r(64, HEX)}`, assign('digitalocean'));
  add('linear-api-key', `lin_api_${r(40)}`, assign('linear'));
  add('atlassian-api-token', `ATATT3${r(186)}`, assign('atlassian'));
  add('postman-api-key', `PMAK-${r(24, HEX)}-${r(34, HEX)}`, assign('postman'));
  add('databricks-token', `dapi${r(32, HEX)}`, assign('databricks'));
  add('cloudflare-api-token', r(40), (v) => `const cloudflare_api_token = "${v}";`);
  add('fastly-api-token', r(32), (v) => `const fastly_api_token = "${v}";`);
  add('vault-token', `hvs.${r(100)}`, assign('vault'));
  add('terraform-cloud-token', `${r(14)}.atlasv1.${r(65)}`, assign('tfc'));
  add('doppler-token', `dp.pt.${r(43)}`, assign('doppler'));
  add('age-secret-key', `AGE-SECRET-KEY-1${r(58, 'QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L')}`, assign('ageIdentity'));
  add('planetscale-token', `pscale_tkn_${r(43)}`, assign('pscale'));
  add('supabase-token', `sbp_${r(40, HEX)}`, assign('supabase'));
  add('jwt', `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ sub: r(12), iat: 1_700_000_000 })}.${r(43, URLSAFE)}`, assign('session'));
  add('database-url', r(20), (v) => `const db = "postgres://app:${v}@db.prod.acme.io:5432/app";`, { severity: 'high' });
  add('url-credentials', r(18), (v) => `const remote = "https://deploy:${v}@git.acme.io/repo.git";`);
  add('generic-secret', r(24), (v) => `const signingSecret = "${v}";`);
  out.push((() => {
    const value = r(28);
    return { detector: 'generic-env-secret', path: '.env.production', text: `PORT=8080\nPAYMENT_SECRET=${value}\n`, value };
  })());
  return out;
}

/** Strings that look like credentials but must not be reported. */
export function secretFalsePositives(seed = 11): Array<{ name: string; path: string; text: string }> {
  const r = makeRand(seed);
  return [
    { name: 'wrong GitHub checksum', path: 'src/a.js', text: `const value = "ghp_${r(36)}";\n` },
    { name: 'wrong npm checksum', path: 'src/b.js', text: `const value = "npm_${r(36)}";\n` },
    { name: 'placeholder Stripe key', path: 'src/c.js', text: `const stripe = "sk_${'live'}_EXAMPLEEXAMPLEEXAMPLEEXAMPLE";\n` },
    { name: 'x-filled token', path: 'src/d.js', text: `const token = "glpat-xxxxxxxxxxxxxxxxxxxxxxxx";\n` },
    { name: 'environment reference', path: 'src/e.js', text: 'const password = process.env.DB_PASSWORD;\nconst secret = "${SECRET}";\n' },
    { name: 'template placeholder', path: 'src/f.py', text: 'API_KEY = "{{ api_key }}"\npassword = "<your-password>"\n' },
    { name: 'changeme', path: 'src/g.js', text: 'const password = "changeme123";\n' },
    { name: 'non-secret name', path: 'src/h.js', text: `const tokenUrl = "https://auth.acme.io/oauth/${r(20)}";\nconst passwordPolicy = "${r(16)}";\n` },
    { name: 'word value', path: 'src/i.js', text: 'const secret = "correct-horse-battery";\nconst apiKeyName = "STRIPE_SECRET_KEY";\n' },
    { name: 'unsigned JWT', path: 'src/j.js', text: `const t = "${b64url({ alg: 'none' })}.${b64url({ sub: r(12) })}.${r(20)}";\n` },
    { name: 'default database password', path: 'src/k.js', text: 'const url = "postgres://postgres:postgres@db.prod.acme.io/app";\n' },
    { name: 'AWS key with repeated characters', path: 'src/l.js', text: 'const id = "AKIAAAAAAAAAAAAAAAAA";\n' },
    { name: 'low-entropy hex', path: 'src/m.js', text: 'const dd_api_key = "00000000000000000000000000000000";\n' },
  ];
}

export interface RuleCase {
  rule: string;
  /** File name under src/ (the extension picks the language). */
  file: string;
  vuln: string;
  /** Variants that must not report the rule. */
  safe?: string[];
  /** Expected autofix: a substring of the + line of the diff. */
  autofix?: string;
}

/** JavaScript / TypeScript: one vulnerable and at least one safe sample per rule. */
export const JS_CASES: RuleCase[] = [
  // ---- taint
  {
    rule: 'js.sql-injection',
    file: 'search.js',
    vuln: `app.get('/search', async (req, res) => {\n  const q = req.query.q;\n  const rows = await db.query("SELECT * FROM items WHERE name = '" + q + "'");\n  res.json(rows);\n});\n`,
    safe: [
      `app.get('/search', async (req, res) => {\n  const rows = await db.query('SELECT * FROM items WHERE name = $1', [req.query.q]);\n  res.json(rows);\n});\n`,
      `app.get('/item', async (req, res) => {\n  const id = Number(req.query.id);\n  const rows = await db.query('SELECT * FROM items WHERE id = ' + id);\n  res.json(rows);\n});\n`,
    ],
  },
  {
    rule: 'js.command-injection',
    file: 'tools.js',
    vuln: `const { exec } = require('child_process');\napp.post('/ping', (req, res) => {\n  exec('ping -c 1 ' + req.body.host, (err, out) => res.send(String(out)));\n});\n`,
    safe: [
      `const { execFile } = require('child_process');\napp.post('/ping', (req, res) => {\n  execFile('ping', ['-c', '1', String(req.body.host)], (err, out) => res.json({ ok: !err }));\n});\n`,
      `const { exec } = require('child_process');\nconst shellQuote = require('shell-quote');\napp.post('/ping', (req, res) => {\n  exec('ping -c 1 ' + shellQuote.quote([req.body.host]), () => res.end());\n});\n`,
    ],
  },
  {
    rule: 'js.code-injection',
    file: 'calc.js',
    vuln: `app.post('/calc', (req, res) => {\n  const result = eval(req.body.expression);\n  res.json({ result });\n});\n`,
    safe: [`app.post('/calc', (req, res) => {\n  const result = JSON.parse(req.body.expression);\n  res.json({ result });\n});\n`],
  },
  {
    rule: 'js.path-traversal',
    file: 'files.js',
    vuln: `const fs = require('fs');\napp.get('/files/:name', (req, res) => {\n  fs.readFile('/srv/uploads/' + req.params.name, (err, data) => res.end(data));\n});\n`,
    safe: [`const fs = require('fs');\nconst path = require('path');\napp.get('/files/:name', (req, res) => {\n  fs.readFile(path.join('/srv/uploads', path.basename(req.params.name)), (err, data) => res.end(data));\n});\n`],
  },
  {
    rule: 'js.open-redirect',
    file: 'login.js',
    vuln: `app.get('/login/done', (req, res) => {\n  res.redirect(req.query.next);\n});\n`,
    safe: [`app.get('/login/done', (req, res) => {\n  res.redirect('/login?next=' + encodeURIComponent(req.query.next));\n});\n`],
  },
  {
    rule: 'js.xss',
    file: 'hello.js',
    vuln: `app.get('/hello', (req, res) => {\n  res.send('<h1>Hello ' + req.query.name + '</h1>');\n});\n`,
    safe: [`const escapeHtml = require('escape-html');\napp.get('/hello', (req, res) => {\n  res.send('<h1>Hello ' + escapeHtml(req.query.name) + '</h1>');\n});\n`],
  },
  {
    rule: 'js.ssrf',
    file: 'webhooks.js',
    vuln: `app.post('/webhooks/test', async (req, res) => {\n  const target = req.body.url;\n  const r = await fetch(target, { method: 'POST' });\n  res.json({ status: r.status });\n});\n`,
    safe: [`app.get('/items/:id', async (req, res) => {\n  const r = await fetch('https://api.acme.io/items/' + encodeURIComponent(req.params.id));\n  res.json(await r.json());\n});\n`],
  },
  {
    rule: 'js.template-injection',
    file: 'render.js',
    vuln: `const ejs = require('ejs');\napp.post('/preview', (req, res) => {\n  res.type('html').end(ejs.render(req.body.template, {}));\n});\n`,
    safe: [`const ejs = require('ejs');\nconst TEMPLATE = '<p><%= name %></p>';\napp.post('/preview', (req, res) => {\n  res.type('html').end(ejs.render(TEMPLATE, { name: req.body.name }));\n});\n`],
  },
  {
    rule: 'js.nosql-injection',
    file: 'auth.js',
    vuln: `app.post('/login', async (req, res) => {\n  const user = await User.findOne({ email: req.body.email, password: req.body.password });\n  res.json({ ok: !!user });\n});\n`,
    safe: [`app.post('/login', async (req, res) => {\n  const user = await User.findOne({ email: String(req.body.email) });\n  res.json({ ok: !!user });\n});\n`],
  },
  {
    rule: 'js.prototype-pollution',
    file: 'prefs.js',
    vuln: `const _ = require('lodash');\napp.post('/prefs', (req, res) => {\n  _.merge(prefs, req.body);\n  res.json(prefs);\n});\n`,
    safe: [`const _ = require('lodash');\napp.post('/prefs', (req, res) => {\n  _.merge(prefs, { theme: String(req.body.theme) });\n  res.json(prefs);\n});\n`],
  },
  {
    rule: 'js.mass-assignment',
    file: 'users.js',
    vuln: `app.post('/users', async (req, res) => {\n  const user = await User.create(req.body);\n  res.json(user);\n});\n`,
    safe: [`app.post('/users', async (req, res) => {\n  const user = await User.create({ name: req.body.name, email: req.body.email });\n  res.json(user);\n});\n`],
  },
  {
    rule: 'js.regex-injection',
    file: 'filter.js',
    vuln: `app.get('/filter', (req, res) => {\n  const re = new RegExp(req.query.pattern);\n  res.json(items.filter((i) => re.test(i.name)));\n});\n`,
    safe: [`const escapeRegExp = require('lodash/escapeRegExp');\napp.get('/filter', (req, res) => {\n  const re = new RegExp(escapeRegExp(req.query.pattern));\n  res.json(items.filter((i) => re.test(i.name)));\n});\n`],
  },
  // ---- crypto
  { rule: 'js.weak-hash', file: 'digest.js', vuln: `const crypto = require('crypto');\nconst digest = crypto.createHash('md5').update(body).digest('hex');\n`, safe: [`const crypto = require('crypto');\nconst digest = crypto.createHash('sha256').update(body).digest('hex');\n`] },
  { rule: 'js.weak-cipher', file: 'cipher.js', vuln: `const crypto = require('crypto');\nconst c = crypto.createCipheriv('des-ede3-cbc', key, iv);\n`, safe: [`const crypto = require('crypto');\nconst c = crypto.createCipheriv('aes-256-gcm', key, iv);\n`] },
  {
    rule: 'js.static-iv',
    file: 'iv.js',
    vuln: `const crypto = require('crypto');\nconst c = crypto.createCipheriv('aes-256-cbc', key, Buffer.from('a1b2c3d4e5f6a7b8'));\n`,
    safe: [`const crypto = require('crypto');\nconst c = crypto.createCipheriv('aes-256-gcm', key, crypto.randomBytes(12));\n`],
  },
  { rule: 'js.insecure-random', file: 'reset.js', vuln: `const resetToken = Math.random().toString(36).slice(2);\n`, safe: [`const jitter = Math.random() * 100;\n`] },
  { rule: 'js.weak-pbkdf2', file: 'kdf.js', vuln: `const crypto = require('crypto');\nconst hash = crypto.pbkdf2Sync(password, salt, 1000, 32, 'sha256');\n`, safe: [`const crypto = require('crypto');\nconst hash = crypto.pbkdf2Sync(password, salt, 600000, 32, 'sha256');\n`] },
  { rule: 'js.weak-rsa-key', file: 'keys.js', vuln: `const crypto = require('crypto');\nconst pair = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });\n`, safe: [`const crypto = require('crypto');\nconst pair = crypto.generateKeyPairSync('rsa', { modulusLength: 4096 });\n`] },
  { rule: 'js.weak-tls-version', file: 'tls.js', vuln: `const tls = require('tls');\nconst socket = tls.connect({ host, port, minVersion: 'TLSv1' });\n`, safe: [`const tls = require('tls');\nconst socket = tls.connect({ host, port, minVersion: 'TLSv1.2' });\n`] },
  {
    rule: 'js.timing-unsafe-compare',
    file: 'hmac.js',
    vuln: `function verify(req) {\n  const signature = req.headers['x-signature'];\n  return signature === expectedSignature;\n}\n`,
    safe: [`const crypto = require('crypto');\nfunction verify(a, b) {\n  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));\n}\n`],
  },
  // ---- JWT
  { rule: 'js.jwt-none-algorithm', file: 'jwt-none.js', vuln: `const jwt = require('jsonwebtoken');\nconst claims = jwt.verify(token, key, { algorithms: ['none'] });\n`, safe: [`const jwt = require('jsonwebtoken');\nconst claims = jwt.verify(token, key, { algorithms: ['RS256'] });\n`] },
  { rule: 'js.jwt-decode-unverified', file: 'jwt-decode.js', vuln: `const jwt = require('jsonwebtoken');\nconst claims = jwt.decode(token);\nconst userId = claims.sub;\n`, safe: [`const jwt = require('jsonwebtoken');\nconst claims = jwt.verify(token, publicKey);\nconst header = jwt.decode(token, { complete: true });\n`] },
  {
    rule: 'js.jwt-ignore-expiration',
    file: 'jwt-exp.js',
    vuln: `const jwt = require('jsonwebtoken');\nconst claims = jwt.verify(token, publicKey, { ignoreExpiration: true });\n`,
    safe: [`const jwt = require('jsonwebtoken');\nconst claims = jwt.verify(token, publicKey, { ignoreExpiration: false });\n`],
    autofix: 'ignoreExpiration: false',
  },
  // ---- CORS, cookies, TLS, headers
  { rule: 'js.cors-permissive', file: 'cors.js', vuln: `const cors = require('cors');\napp.use(cors());\n`, safe: [`const cors = require('cors');\napp.use(cors({ origin: ['https://app.acme.io'] }));\n`] },
  {
    rule: 'js.cookie-insecure',
    file: 'session.js',
    vuln: `app.post('/session', (req, res) => {\n  res.cookie('sid', sessionId, { httpOnly: false, secure: true });\n  res.end();\n});\n`,
    safe: [`app.post('/session', (req, res) => {\n  res.cookie('sid', sessionId, { httpOnly: true, secure: true, sameSite: 'lax' });\n  res.end();\n});\n`],
    autofix: 'httpOnly: true',
  },
  {
    rule: 'js.tls-verification-disabled',
    file: 'agent.js',
    vuln: `const https = require('https');\nconst agent = new https.Agent({ rejectUnauthorized: false });\n`,
    safe: [`const https = require('https');\nconst agent = new https.Agent({ rejectUnauthorized: true, ca });\n`],
    autofix: 'rejectUnauthorized: true',
  },
  { rule: 'js.security-header-disabled', file: 'helmet.js', vuln: `const helmet = require('helmet');\napp.use(helmet({ contentSecurityPolicy: false }));\n`, safe: [`const helmet = require('helmet');\napp.use(helmet());\n`] },
  // ---- code execution and deserialization
  { rule: 'js.eval-dynamic', file: 'plugins.js', vuln: `function load(source) {\n  return eval(source);\n}\n`, safe: [`function load() {\n  return eval('1 + 1');\n}\n`] },
  {
    rule: 'js.spawn-shell',
    file: 'spawn.js',
    vuln: `const { spawn } = require('child_process');\nconst child = spawn(command, args, { shell: true });\n`,
    safe: [`const { spawn } = require('child_process');\nconst child = spawn(command, args, { stdio: 'inherit' });\n`],
    autofix: 'shell: false',
  },
  { rule: 'js.node-serialize', file: 'serialize.js', vuln: `const serialize = require('node-serialize');\nconst obj = serialize.unserialize(cookie);\n`, safe: [`const obj = JSON.parse(cookie);\n`] },
  { rule: 'js.vm-not-sandbox', file: 'sandbox.js', vuln: `const vm = require('vm');\nconst out = vm.runInNewContext(code, { console });\n`, safe: [`const out = JSON.parse(code);\n`] },
  { rule: 'js.deprecated-buffer', file: 'buffer.js', vuln: `const buf = new Buffer(data);\n`, safe: [`const buf = Buffer.from(data);\n`], autofix: 'Buffer.from(data)' },
  { rule: 'js.xxe', file: 'xml.js', vuln: `const libxmljs = require('libxmljs');\nconst doc = libxmljs.parseXml(xml, { noent: true });\n`, safe: [`const libxmljs = require('libxmljs');\nconst doc = libxmljs.parseXml(xml, { noent: false });\n`], autofix: 'noent: false' },
  // ---- DOM and frontend
  {
    rule: 'js.react-dangerous-html',
    file: 'Comment.jsx',
    vuln: `export function Comment({ html }) {\n  return <div dangerouslySetInnerHTML={{ __html: html }} />;\n}\n`,
    safe: [`import DOMPurify from 'dompurify';\nexport function Comment({ html }) {\n  return <div dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(html) }} />;\n}\n`],
  },
  { rule: 'js.dom-html-sink', file: 'widget.js', vuln: `function render(el, html) {\n  el.innerHTML = html;\n}\n`, safe: [`function render(el, text) {\n  el.textContent = text;\n}\n`] },
  { rule: 'js.postmessage-wildcard', file: 'embed.js', vuln: `window.parent.postMessage({ token: session.id }, '*');\n`, safe: [`window.parent.postMessage({ ready: true }, 'https://app.acme.io');\n`] },
  {
    rule: 'js.message-origin-unchecked',
    file: 'listener.js',
    vuln: `window.addEventListener('message', (event) => {\n  applySettings(event.data);\n});\n`,
    safe: [`window.addEventListener('message', (event) => {\n  if (event.origin !== 'https://app.acme.io') return;\n  applySettings(event.data);\n});\n`],
  },
  { rule: 'js.angular-bypass-sanitizer', file: 'preview.component.ts', vuln: `export class Preview {\n  html = this.sanitizer.bypassSecurityTrustHtml(this.raw);\n}\n`, safe: [`export class Preview {\n  html = this.sanitizer.sanitize(SecurityContext.HTML, this.raw);\n}\n`] },
  // ---- other
  { rule: 'js.redos', file: 'validate.js', vuln: `const re = /^(a+)+$/;\n`, safe: [`const re = /^a+$/;\n`] },
  {
    rule: 'js.insecure-http-url',
    file: 'partner.js',
    vuln: `async function charge(body) {\n  return fetch('http://api.partner-payments.com/v1/charges', { method: 'POST', body });\n}\n`,
    safe: [`async function charge(body) {\n  await fetch('http://localhost:8080/health');\n  return fetch('https://api.partner-payments.com/v1/charges', { method: 'POST', body });\n}\n`],
  },
  { rule: 'js.sensitive-logging', file: 'signup.js', vuln: `function signup(email, password) {\n  console.log('signup', email, password);\n}\n`, safe: [`function signup(email, password) {\n  console.log('signup', email);\n}\n`] },
  { rule: 'js.mongo-where', file: 'mongo.js', vuln: `const users = await db.collection('users').find({ $where: 'this.age > ' + age }).toArray();\n`, safe: [`const users = await db.collection('users').find({ age: { $gt: age } }).toArray();\n`] },
  {
    rule: 'js.jwt-hardcoded-secret',
    file: 'tokens.js',
    vuln: `const jwt = require('jsonwebtoken');\nconst token = jwt.sign({ sub: user.id }, 'kitchen-sink-signing', { expiresIn: '1h' });\n`,
    safe: [`const jwt = require('jsonwebtoken');\nconst token = jwt.sign({ sub: user.id }, process.env.JWT_SECRET, { expiresIn: '1h' });\n`],
  },
  {
    rule: 'js.cors-credentials-any-origin',
    file: 'cors-credentials.js',
    vuln: `const cors = require('cors');\napp.use(cors({ origin: true, credentials: true }));\n`,
    safe: [`const cors = require('cors');\napp.use(cors({ origin: ['https://app.acme.io'], credentials: true }));\n`],
  },
  {
    rule: 'js.hardcoded-session-secret',
    file: 'express-session.js',
    vuln: `const session = require('express-session');\napp.use(session({ secret: 'keyboard cat', resave: false }));\n`,
    safe: [`const session = require('express-session');\napp.use(session({ secret: process.env.SESSION_SECRET, resave: false }));\n`],
  },
  {
    rule: 'js.sql-string-build',
    file: 'repo.js',
    vuln: `function findByName(name) {\n  return db.query("SELECT * FROM users WHERE name = '" + name + "'");\n}\n`,
    safe: [`function findByName(name) {\n  return db.query('SELECT * FROM users WHERE name = $1', [name]);\n}\n`],
  },
];

/** Python, Go, Java and Ruby samples. */
export const PACK_CASES: RuleCase[] = [
  {
    rule: 'py.sql-injection',
    file: 'app/views.py',
    vuln: `@app.route("/user")\ndef user():\n    name = request.args.get("name")\n    cursor.execute("SELECT * FROM users WHERE name = '%s'" % name)\n    return "ok"\n`,
    safe: [`@app.route("/user")\ndef user():\n    name = request.args.get("name")\n    cursor.execute("SELECT * FROM users WHERE name = %s", (name,))\n    return "ok"\n`],
  },
  {
    rule: 'py.command-injection',
    file: 'app/ping.py',
    vuln: `@app.route("/ping")\ndef ping():\n    host = request.args.get("host")\n    os.system("ping -c 1 " + host)\n    return "ok"\n`,
    safe: [`@app.route("/ping")\ndef ping():\n    host = request.args.get("host")\n    subprocess.run(["ping", "-c", "1", host])\n    return "ok"\n`],
  },
  { rule: 'py.ssrf', file: 'app/fetch.py', vuln: `@app.route("/fetch")\ndef fetch():\n    return requests.get(request.args["url"]).text\n`, safe: [`@app.route("/fetch")\ndef fetch():\n    return requests.get("https://api.acme.io/status").text\n`] },
  { rule: 'py.yaml-load', file: 'app/config.py', vuln: `import yaml\nconfig = yaml.load(raw)\n`, safe: [`import yaml\nconfig = yaml.load(raw, Loader=yaml.SafeLoader)\n`], autofix: 'yaml.safe_load(raw)' },
  { rule: 'py.unsafe-deserialization', file: 'app/cache.py', vuln: `import pickle\nvalue = pickle.loads(blob)\n`, safe: [`import json\nvalue = json.loads(blob)\n`] },
  { rule: 'py.weak-hash', file: 'app/etag.py', vuln: `import hashlib\ndigest = hashlib.md5(body).hexdigest()\n`, safe: [`import hashlib\ndigest = hashlib.md5(body, usedforsecurity=False).hexdigest()\n`] },
  { rule: 'py.tls-verify-disabled', file: 'app/client.py', vuln: `import requests\nr = requests.get(url, verify=False)\n`, safe: [`import requests\nr = requests.get(url, timeout=5)\n`], autofix: 'verify=True' },
  { rule: 'py.debug-enabled', file: 'app/main.py', vuln: `if __name__ == "__main__":\n    app.run(host="0.0.0.0", debug=True)\n`, safe: [`if __name__ == "__main__":\n    app.run(host="0.0.0.0", debug=False)\n`] },
  {
    rule: 'go.sql-injection',
    file: 'internal/users.go',
    vuln: `func getUser(w http.ResponseWriter, r *http.Request) {\n\tid := r.URL.Query().Get("id")\n\trows, _ := db.Query("SELECT * FROM users WHERE id = " + id)\n\tdefer rows.Close()\n}\n`,
    safe: [`func getUser(w http.ResponseWriter, r *http.Request) {\n\tid := r.URL.Query().Get("id")\n\trows, _ := db.Query("SELECT * FROM users WHERE id = $1", id)\n\tdefer rows.Close()\n}\n`],
  },
  {
    rule: 'go.command-injection',
    file: 'internal/tools.go',
    vuln: `func run(w http.ResponseWriter, r *http.Request) {\n\tdir := r.FormValue("dir")\n\tout, _ := exec.Command("sh", "-c", "ls "+dir).Output()\n\tw.Write(out)\n}\n`,
    safe: [`func run(w http.ResponseWriter, r *http.Request) {\n\tout, _ := exec.Command("ls", "/srv/data").Output()\n\tw.Write(out)\n}\n`],
  },
  { rule: 'go.tls-insecure-skip-verify', file: 'internal/client.go', vuln: `var client = &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}}\n`, safe: [`var client = &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12}}}\n`], autofix: 'InsecureSkipVerify: false' },
  { rule: 'go.weak-hash', file: 'internal/etag.go', vuln: `func etag(b []byte) [16]byte {\n\treturn md5.Sum(b)\n}\n`, safe: [`func etag(b []byte) [32]byte {\n\treturn sha256.Sum256(b)\n}\n`] },
  {
    rule: 'java.sql-injection',
    file: 'src/main/java/com/acme/UserServlet.java',
    vuln: `public class UserServlet extends HttpServlet {\n  protected void doGet(HttpServletRequest request, HttpServletResponse response) throws Exception {\n    String id = request.getParameter("id");\n    Statement st = conn.createStatement();\n    ResultSet rs = st.executeQuery("SELECT * FROM users WHERE id = '" + id + "'");\n  }\n}\n`,
    safe: [`public class UserServlet extends HttpServlet {\n  protected void doGet(HttpServletRequest request, HttpServletResponse response) throws Exception {\n    String id = request.getParameter("id");\n    PreparedStatement ps = conn.prepareStatement("SELECT * FROM users WHERE id = ?");\n    ps.setString(1, id);\n  }\n}\n`],
  },
  {
    rule: 'java.command-injection',
    file: 'src/main/java/com/acme/Ping.java',
    vuln: `public class Ping {\n  void ping(HttpServletRequest request) throws Exception {\n    Runtime.getRuntime().exec("ping -c 1 " + request.getParameter("host"));\n  }\n}\n`,
    safe: [`public class Ping {\n  void ping() throws Exception {\n    Runtime.getRuntime().exec(new String[] { "ping", "-c", "1", "127.0.0.1" });\n  }\n}\n`],
  },
  { rule: 'java.weak-hash', file: 'src/main/java/com/acme/Etag.java', vuln: `class Etag {\n  MessageDigest md = MessageDigest.getInstance("MD5");\n}\n`, safe: [`class Etag {\n  MessageDigest md = MessageDigest.getInstance("SHA-256");\n}\n`] },
  {
    rule: 'java.xxe',
    file: 'src/main/java/com/acme/Xml.java',
    vuln: `class Xml {\n  DocumentBuilderFactory dbf = DocumentBuilderFactory.newInstance();\n}\n`,
    safe: [`class Xml {\n  DocumentBuilderFactory dbf = DocumentBuilderFactory.newInstance();\n  { dbf.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true); }\n}\n`],
  },
  {
    rule: 'rb.sql-injection',
    file: 'app/controllers/users_controller.rb',
    vuln: `class UsersController < ApplicationController\n  def index\n    @users = User.where("name = '#{params[:name]}'")\n  end\nend\n`,
    safe: [
      `class UsersController < ApplicationController\n  def index\n    @users = User.where("name = ?", params[:name])\n  end\nend\n`,
      `class UsersController < ApplicationController\n  def index\n    @users = User.where(name: params[:name])\n  end\nend\n`,
    ],
  },
  {
    rule: 'rb.command-injection',
    file: 'app/controllers/images_controller.rb',
    vuln: `class ImagesController < ApplicationController\n  def convert\n    system("convert #{params[:file]} out.png")\n  end\nend\n`,
    safe: [`class ImagesController < ApplicationController\n  def convert\n    system("convert", params[:file], "out.png")\n  end\nend\n`],
  },
  { rule: 'rb.mass-assignment', file: 'app/controllers/accounts_controller.rb', vuln: `class AccountsController < ApplicationController\n  def create\n    Account.create(params[:account])\n  end\nend\n`, safe: [`class AccountsController < ApplicationController\n  def create\n    Account.create(params.require(:account).permit(:name))\n  end\nend\n`] },
  { rule: 'rb.unsafe-deserialization', file: 'lib/loader.rb', vuln: `config = YAML.load(body)\n`, safe: [`config = YAML.safe_load(body)\n`], autofix: 'YAML.safe_load(body)' },
  {
    rule: 'py.path-traversal',
    file: 'app/download.py',
    vuln: `@app.route("/download")\ndef download():\n    name = request.args.get("file")\n    return open("/srv/files/" + name).read()\n`,
    safe: [`@app.route("/download")\ndef download():\n    name = os.path.basename(request.args.get("file"))\n    return send_from_directory("/srv/files", name)\n`],
  },
  {
    rule: 'py.open-redirect',
    file: 'app/auth.py',
    vuln: `@app.route("/done")\ndef done():\n    return redirect(request.args.get("next"))\n`,
    safe: [`@app.route("/done")\ndef done():\n    return redirect(url_for("home"))\n`],
  },
  { rule: 'py.insecure-tempfile', file: 'app/export.py', vuln: `import tempfile\npath = tempfile.mktemp()\n`, safe: [`import tempfile\nfd, path = tempfile.mkstemp()\n`], autofix: 'mkstemp' },
  {
    rule: 'go.ssrf',
    file: 'internal/proxy.go',
    vuln: `func proxy(w http.ResponseWriter, r *http.Request) {\n\ttarget := r.URL.Query().Get("url")\n\tresp, _ := http.Get(target)\n\tdefer resp.Body.Close()\n}\n`,
    safe: [`func proxy(w http.ResponseWriter, r *http.Request) {\n\tresp, _ := http.Get("https://api.acme.io/status")\n\tdefer resp.Body.Close()\n}\n`],
  },
  {
    rule: 'go.path-traversal',
    file: 'internal/files.go',
    vuln: `func serve(w http.ResponseWriter, r *http.Request) {\n\tname := r.URL.Query().Get("name")\n\tdata, _ := os.ReadFile("/srv/files/" + name)\n\tw.Write(data)\n}\n`,
    safe: [`func serve(w http.ResponseWriter, r *http.Request) {\n\tname := filepath.Base(r.URL.Query().Get("name"))\n\tdata, _ := os.ReadFile(filepath.Join("/srv/files", name))\n\tw.Write(data)\n}\n`],
  },
  {
    rule: 'go.insecure-random',
    file: 'internal/token.go',
    vuln: `package auth\n\nimport "math/rand"\n\nfunc newReset() string {\n\tresetToken := fmt.Sprint(rand.Int63())\n\treturn resetToken\n}\n`,
    safe: [`package auth\n\nimport "math/rand"\n\nfunc backoff() int {\n\treturn rand.Intn(100)\n}\n`],
  },
  {
    rule: 'java.path-traversal',
    file: 'src/main/java/com/acme/Download.java',
    vuln: `public class Download {\n  void get(HttpServletRequest request) throws Exception {\n    String name = request.getParameter("file");\n    File f = new File("/srv/files/" + name);\n  }\n}\n`,
    safe: [`public class Download {\n  void get() throws Exception {\n    File f = new File("/srv/files/report.pdf");\n  }\n}\n`],
  },
  {
    rule: 'java.insecure-random',
    file: 'src/main/java/com/acme/Tokens.java',
    vuln: `class Tokens {\n  String reset() {\n    String resetToken = Long.toString(new Random().nextLong());\n    return resetToken;\n  }\n}\n`,
    safe: [`class Tokens {\n  String reset() {\n    String resetToken = Long.toString(new SecureRandom().nextLong());\n    int jitter = new Random().nextInt(100);\n    return resetToken + jitter;\n  }\n}\n`],
  },
  {
    rule: 'java.unsafe-deserialization',
    file: 'src/main/java/com/acme/Session.java',
    vuln: `class Session {\n  Object read(InputStream in) throws Exception {\n    return new ObjectInputStream(in).readObject();\n  }\n}\n`,
    safe: [`class Session {\n  Object read(InputStream in) throws Exception {\n    return mapper.readValue(in, SessionData.class);\n  }\n}\n`],
  },
  {
    rule: 'rb.open-redirect',
    file: 'app/controllers/sessions_controller.rb',
    vuln: `class SessionsController < ApplicationController\n  def done\n    redirect_to params[:return_to]\n  end\nend\n`,
    safe: [`class SessionsController < ApplicationController\n  def done\n    redirect_to root_path\n  end\nend\n`],
  },
  { rule: 'rb.code-injection', file: 'app/controllers/calc_controller.rb', vuln: `class CalcController < ApplicationController\n  def show\n    render plain: eval(params[:expr])\n  end\nend\n`, safe: [`class CalcController < ApplicationController\n  def show\n    render plain: Integer(params[:expr])\n  end\nend\n`] },
  { rule: 'rb.csrf-disabled', file: 'app/controllers/api_controller.rb', vuln: `class ApiController < ApplicationController\n  skip_before_action :verify_authenticity_token\nend\n`, safe: [`class ApiController < ApplicationController\n  protect_from_forgery with: :exception\nend\n`] },
];
