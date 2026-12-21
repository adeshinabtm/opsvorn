// JavaScript / TypeScript rules. The taint rules run on the TypeScript AST engine when the
// compiler is available and on the token engine otherwise; pattern rules run in both modes.
import { callArgs, codeLineAt, sink } from '../engine';
import { rule, type RuleDef, type SourceFile } from '../rules';

export const JS_SOURCES = [
  /\b(?:req|request)\.(?:query|body|params|headers|cookies|signedCookies|files?|url|originalUrl|path|hostname|rawBody)\b/,
  /\b(?:req|request)\.(?:get|header|param)\s*\(|\b(?:req|request)\.(?:json|formData|text)\s*\(\s*\)/,
  /\bctx\.(?:query|params|querystring|headers?|request\.(?:body|query|files|headers?|rawBody)|cookies\.get\s*\(|req\.(?:query|body|params|url))/,
  /\bc\.req\.(?:query|queries|param|json|text|formData|parseBody|header)\s*\(/,
  /\bevent\.(?:body|queryStringParameters|multiValueQueryStringParameters|pathParameters|headers|rawPath|rawQueryString)\b/,
  /(?<![\w$])(?:window\.)?location\.(?:search|hash)\b|\bdocument\.(?:URL|documentURI|referrer|cookie)\b|\bwindow\.name\b/,
  /\b(?:searchParams|urlSearchParams|formData)\.get\s*\(/,
];

/** Command-line arguments: untrusted for injection sinks, but not for paths (CLIs legitimately open the files they are given). */
const ARGV = /\bprocess\.argv\b/;
const INPUT_AND_ARGV = [...JS_SOURCES, ARGV];

/** Only values that can be objects (JSON bodies and qs-parsed query strings) allow operator or prototype injection. */
const OBJECT_SOURCES = [/\b(?:req|request)\.(?:body|query)\b/, /\bctx\.request\.(?:body|query)\b|\bctx\.query\b/, /\bevent\.body\b/, /\b(?:req|request)\.json\s*\(\s*\)/];

const NUMERIC = /(?<![\w$.])(?:Number(?:\.parse(?:Int|Float)|\.isInteger|\.isFinite)?|parseInt|parseFloat|Boolean|isNaN|Math\.\w+)\s*\(/;
const langs: RuleDef['languages'] = ['javascript', 'typescript'];

const RES_WRITE = /\b(?:res|response|reply)\s*(?:\.\s*(?:status|code|type|set|header)\s*\([^)]*\)\s*)*\.\s*(?:send|write|end)\s*\(/;
const BODY_ONLY = /^\s*(?:\{\s*\.\.\.\s*)?(?:req|request|ctx\.request)\.body\s*\}?\s*$/;

const SECURITY_WORDS = new Set([
  'token', 'secret', 'password', 'passwd', 'pwd', 'nonce', 'salt', 'otp', 'session', 'sid', 'apikey', 'csrf', 'xsrf', 'reset',
  'verification', 'verify', 'auth', 'uuid', 'guid', 'invite', 'coupon', 'pin', 'captcha', 'challenge', 'iv', 'key',
]);

/** True when identifiers on the line suggest a security use (tokens, secrets, one-time codes). */
export function securityContext(line: string): boolean {
  if (/\bkey\s*=\s*\{/.test(line)) return false; // React list keys
  const words = line.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/);
  return words.some((w) => SECURITY_WORDS.has(w)) || /api_?key/i.test(line);
}

const QUANTIFIED_ATOM = /(?:\\.|\[(?:[^\]\\]|\\.)*\]|[^\\[\]()|])(?:[+*?]|\{\d+(?:,\d*)?\})\??/g;

/**
 * Nested unbounded quantifiers where the inner group has no mandatory literal, such as (a+)+ or (\w+\s?)*.
 * Groups that must consume a separator each round, like (\s*,\s*)+, are not flagged.
 */
export function catastrophicRegex(src: string): boolean {
  const group = /\((\?(?::|<?[=!]|<[A-Za-z]\w*>))?((?:[^()\\]|\\.)*)\)(?:[+*]|\{\d+,\d*\})/g;
  let m: RegExpExecArray | null;
  while ((m = group.exec(src))) {
    if (m[1] && /[=!]/.test(m[1])) continue;
    const inner = m[2] ?? '';
    if (!/(?:^|[^\\])(?:\\\\)*[+*]|\{\d+,\d*\}/.test(inner)) continue;
    if (inner.replace(QUANTIFIED_ATOM, '').replace(/[|^$]/g, '') === '') return true;
  }
  return false;
}

/** Arguments of the call whose callee (ending in "(") the match covers, as code-view text. */
export function argsAt(f: SourceFile, m: RegExpExecArray): string[] {
  const open = m.index + m[0].length - 1;
  if (f.masked.bare[open] !== '(') return [];
  return callArgs(f.masked.bare, open).args.map((a) => f.masked.code.slice(a.offset, a.offset + a.text.length).trim());
}

export const JS_TAINT_RULES: RuleDef[] = [
  rule('js.sql-injection', 'SQL injection', {
    languages: langs,
    kind: 'taint',
    severity: 'critical',
    cwe: ['CWE-89'],
    owasp: 'A03',
    message: 'User input reaches a SQL query built with string concatenation or a template literal.',
    fix: 'Use placeholders and pass values separately: db.query("SELECT … WHERE id = $1", [id]), or a sql`` tagged template.',
    help: 'node-postgres, mysql2, knex, Sequelize, Prisma and Drizzle all support bind parameters. Interpolating request data into the query text lets an attacker rewrite the query.',
    taint: {
      sources: INPUT_AND_ARGV,
      sanitizers: [NUMERIC, /\b(?:escape|escapeLiteral|escapeIdentifier|SqlString\.escape|mysql\.escape|pgFormat|format\.literal)\s*\(/],
      sinks: [
        sink(/\.(?:query|execute|raw|whereRaw|orWhereRaw|havingRaw|joinRaw|orderByRaw|groupByRaw|unsafe|\$queryRawUnsafe|\$executeRawUnsafe)\s*\(/, 'SQL query', {
          arg: 0,
          argMatch: /^(?!\s*(?:req|request|ctx(?:\.request)?)\.(?:body|query|params|headers)\s*$)/,
        }),
        sink(/\.(?:where|andWhere|orWhere|having)\s*\(/, 'query builder', { arg: 0, argMatch: /^\s*(?:`[^`]*\$\{|['"][^'"]*['"]\s*\+|[\s\S]*\+\s*['"`])/ }),
      ],
    },
  }),
  rule('js.command-injection', 'OS command injection', {
    languages: langs,
    kind: 'taint',
    severity: 'critical',
    cwe: ['CWE-78'],
    owasp: 'A03',
    message: 'User input reaches a shell command.',
    fix: 'Use execFile/spawn with an argument array and no shell, and validate the values.',
    help: 'child_process.exec and execSync run their argument through /bin/sh, so characters such as ;, | and $() in user input start new commands.',
    taint: {
      sources: INPUT_AND_ARGV,
      sanitizers: [NUMERIC, /\b(?:shellEscape|shellQuote|quote|escapeShellArg)\s*\(/],
      sinks: [
        sink(/(?<![\w$.])(?:exec|execSync)\s*\(/, 'child_process.exec', { arg: 0 }),
        sink(/\b(?:child_process|childProcess|cp|proc|shell|shelljs)\.(?:exec|execSync)\s*\(/, 'child_process.exec', { arg: 0 }),
        sink(/(?<![\w$.])(?:(?:child_process|childProcess|cp)\.)?(?:spawn|spawnSync|execFile|execFileSync)\s*\(/, 'spawn with shell: true', { arg: 'any', when: /shell\s*:\s*true/ }),
        sink(/\b(?:execa\.command|execaCommand|execaCommandSync)\s*\(/, 'execa command', { arg: 0 }),
      ],
    },
  }),
  rule('js.code-injection', 'Code injection', {
    languages: langs,
    kind: 'taint',
    severity: 'critical',
    cwe: ['CWE-95'],
    owasp: 'A03',
    message: 'User input is evaluated as JavaScript.',
    fix: 'Never evaluate input; parse data with JSON.parse and dispatch through a lookup table.',
    taint: {
      sources: INPUT_AND_ARGV,
      sinks: [
        sink(/(?<![\w$.])eval\s*\(/, 'eval', { arg: 0 }),
        sink(/\bnew\s+Function\s*\(/, 'new Function', { arg: 'any' }),
        sink(/\bvm\.(?:runInNewContext|runInThisContext|runInContext|compileFunction)\s*\(/, 'vm', { arg: 0 }),
        sink(/\bnew\s+vm\.Script\s*\(/, 'vm.Script', { arg: 0 }),
        sink(/(?<![\w$.])(?:setTimeout|setInterval)\s*\(/, 'string timer', { arg: 0, argMatch: /^\s*(?:[`'"]|[^,=]*\+)/ }),
      ],
    },
  }),
  rule('js.path-traversal', 'Path traversal', {
    languages: langs,
    kind: 'taint',
    severity: 'high',
    cwe: ['CWE-22'],
    owasp: 'A01',
    message: 'User input controls a filesystem path.',
    fix: 'Use path.basename() for file names, or resolve the path and check it starts with the base directory.',
    taint: {
      sources: JS_SOURCES,
      sanitizers: [NUMERIC, /\b(?:path\.basename|basename|sanitizeFilename|sanitizePath)\s*\(/],
      sinks: [
        sink(
          /\bfs(?:\.promises)?\.(?:readFile|readFileSync|createReadStream|writeFile|writeFileSync|createWriteStream|appendFile|appendFileSync|unlink|unlinkSync|rm|rmSync|rmdir|readdir|readdirSync|open|openSync|copyFile|rename|access|stat)\s*\(/,
          'fs',
          { arg: 0 },
        ),
        sink(/(?<![\w$.])(?:readFile|readFileSync|writeFile|writeFileSync|createReadStream|createWriteStream|unlink|rm)\s*\(/, 'fs', { arg: 0 }),
        sink(/\b(?:res|reply|response)\.(?:sendFile|download)\s*\(/, 'res.sendFile', { arg: 0 }),
        sink(/(?<![\w$.])require\s*\(/, 'dynamic require', { arg: 0 }),
      ],
    },
  }),
  rule('js.open-redirect', 'Open redirect', {
    languages: langs,
    kind: 'taint',
    severity: 'medium',
    cwe: ['CWE-601'],
    owasp: 'A01',
    message: 'User input controls a redirect target.',
    fix: 'Only redirect to relative paths (starting with a single "/") or allow-listed hosts.',
    taint: {
      sources: JS_SOURCES,
      sanitizers: [/\b(?:isSafeUrl|isSafeRedirect|isRelativeUrl|isAllowedUrl|isAllowedHost|safeRedirect|encodeURIComponent)\s*\(/i],
      sinks: [
        sink(/\b(?:res|reply|response|ctx)\.redirect\s*\(/, 'redirect', { arg: 'any' }),
        sink(/\bNextResponse\.redirect\s*\(/, 'NextResponse.redirect', { arg: 0 }),
        sink(/(?<![\w$.])redirect\s*\(/, 'redirect', { arg: 0 }),
        sink(/(?<![\w$])(?:window\.|document\.)?location(?:\.href)?\s*=(?!=)/, 'location assignment'),
        sink(/(?<![\w$])(?:window\.|document\.)?location\.(?:assign|replace)\s*\(/, 'location.assign', { arg: 0 }),
      ],
    },
  }),
  rule('js.xss', 'Cross-site scripting', {
    languages: langs,
    kind: 'taint',
    severity: 'high',
    cwe: ['CWE-79'],
    owasp: 'A03',
    message: 'User input is written into HTML without escaping.',
    fix: 'Render through an auto-escaping template engine or React, or escape the value (escape-html, DOMPurify for HTML).',
    taint: {
      sources: JS_SOURCES,
      sanitizers: [
        NUMERIC,
        /\b(?:escape|escapeHtml|escapeHTML|htmlEscape|encodeHTML|sanitize|sanitizeHtml|DOMPurify\.sanitize|purify\.sanitize|xss|filterXSS|validator\.escape|he\.encode|he\.escape|encodeURIComponent|JSON\.stringify)\s*\(/,
      ],
      sinks: [
        sink(/\.(?:send|write|end)\s*\(/, 'HTTP response', { arg: 0, when: RES_WRITE }),
        sink(/\.(?:innerHTML|outerHTML)\s*=(?!=)/, 'innerHTML'),
        sink(/\bdocument\.(?:write|writeln)\s*\(/, 'document.write', { arg: 'any' }),
        sink(/\.insertAdjacentHTML\s*\(/, 'insertAdjacentHTML', { arg: 1 }),
        sink(/\bctx\.body\s*=(?!=)/, 'ctx.body', { argMatch: /^\s*[`'"]/ }),
      ],
    },
  }),
  rule('js.ssrf', 'Server-side request forgery', {
    languages: langs,
    kind: 'taint',
    severity: 'high',
    cwe: ['CWE-918'],
    owasp: 'A10',
    message: 'User input controls the URL of an outbound request.',
    fix: 'Allow-list destination hosts and schemes, and block private address ranges.',
    taint: {
      sources: JS_SOURCES,
      sanitizers: [NUMERIC, /\b(?:isAllowedUrl|isAllowedHost|validateUrl|assertAllowed\w*|isSafeUrl|encodeURIComponent)\s*\(/i],
      sinks: [
        sink(/(?<![\w$.])fetch\s*\(/, 'fetch', { arg: 0 }),
        sink(/\baxios(?:\.(?:get|post|put|patch|delete|head|request))?\s*\(/, 'axios', { arg: 0 }),
        sink(/\b(?:http|https)\.(?:get|request)\s*\(/, 'http.request', { arg: 0 }),
        sink(/(?<![\w$.])got(?:\.(?:get|post|put|patch|delete|stream))?\s*\(/, 'got', { arg: 0 }),
        sink(/\b(?:needle|superagent|undici)\.(?:get|post|put|request|fetch)\s*\(/, 'HTTP client', { arg: 0 }),
        sink(/\bnew\s+WebSocket\s*\(/, 'WebSocket', { arg: 0 }),
      ],
    },
  }),
  rule('js.template-injection', 'Server-side template injection', {
    languages: langs,
    kind: 'taint',
    severity: 'high',
    cwe: ['CWE-1336'],
    owasp: 'A03',
    message: 'User input is compiled as a template.',
    fix: 'Compile fixed templates and pass user input as data.',
    taint: {
      sources: JS_SOURCES,
      sinks: [
        sink(/\b(?:ejs\.render|pug\.render|pug\.compile|Handlebars\.compile|handlebars\.compile|nunjucks\.renderString|_\.template|lodash\.template|dot\.template|doT\.template)\s*\(/, 'template compile', { arg: 0 }),
      ],
    },
  }),
  rule('js.nosql-injection', 'NoSQL injection', {
    languages: langs,
    kind: 'taint',
    severity: 'high',
    cwe: ['CWE-943'],
    owasp: 'A03',
    message: 'A request value reaches a MongoDB query, so an attacker can send operators such as {"$ne": null}.',
    fix: 'Cast values to strings (String(x)) or sanitize with mongo-sanitize before querying.',
    taint: {
      sources: OBJECT_SOURCES,
      sanitizers: [/(?<![\w$.])(?:String|sanitize|mongoSanitize|escape)\s*\(|\.toString\s*\(\s*\)|\bnew\s+(?:ObjectId|Types\.ObjectId)\s*\(|\b(?:ObjectId|Types\.ObjectId)\s*\(/],
      sinks: [
        sink(/\.(?:find|findOne|findOneAndUpdate|findOneAndDelete|findOneAndReplace|updateOne|updateMany|deleteOne|deleteMany|countDocuments)\s*\(/, 'MongoDB query', {
          arg: 0,
          argMatch: /^\s*(?:\{|(?:req|request|ctx\.request)\.(?:body|query)\b|[A-Za-z_$][\w$]*\s*$)/,
        }),
      ],
    },
  }),
  rule('js.prototype-pollution', 'Prototype pollution', {
    languages: langs,
    kind: 'taint',
    severity: 'medium',
    cwe: ['CWE-1321'],
    owasp: 'A08',
    message: 'A request object is deep-merged into another object, which can modify Object.prototype via "__proto__".',
    fix: 'Validate the input shape, merge into Object.create(null), or reject __proto__/constructor keys.',
    taint: {
      sources: OBJECT_SOURCES,
      // Primitives cannot carry a __proto__ key.
      sanitizers: [NUMERIC, /(?<![\w$.])String\s*\(|\.toString\s*\(\s*\)/],
      sinks: [
        sink(/\b(?:_|lodash)\.(?:merge|mergeWith|defaultsDeep|set|setWith|zipObjectDeep)\s*\(/, 'deep merge', { arg: 'any' }),
        sink(/(?<![\w$.])(?:merge|deepMerge|mergeDeep|defaultsDeep|deepExtend)\s*\(/, 'deep merge', { arg: 'any' }),
        sink(/\$\.extend\s*\(/, 'jQuery.extend(true)', { arg: 'any', when: /extend\s*\(\s*true/ }),
      ],
    },
  }),
  rule('js.mass-assignment', 'Mass assignment', {
    languages: langs,
    kind: 'taint',
    severity: 'medium',
    cwe: ['CWE-915'],
    owasp: 'A08',
    message: 'The whole request body is written to a model, so callers can set fields such as role or isAdmin.',
    fix: 'Pick the allowed fields explicitly or validate the body with a schema first.',
    taint: {
      sources: [/\b(?:req|request|ctx\.request)\.body\b/],
      sinks: [
        sink(/\.(?:create|insert|insertMany|build|upsert|update|updateOne|findByIdAndUpdate|findOneAndUpdate|bulkCreate)\s*\(/, 'model write', { arg: 'any', argMatch: BODY_ONLY }),
        sink(/\bObject\.assign\s*\(/, 'Object.assign', { arg: 1, argMatch: BODY_ONLY }),
        sink(/\bnew\s+[A-Z]\w*\s*\(/, 'model constructor', { arg: 0, argMatch: BODY_ONLY }),
      ],
    },
  }),
  rule('js.regex-injection', 'Regular expression injection', {
    languages: langs,
    kind: 'taint',
    severity: 'medium',
    cwe: ['CWE-1333'],
    owasp: 'A03',
    message: 'User input is compiled into a regular expression (ReDoS or pattern injection).',
    fix: 'Escape the value (escape-string-regexp / lodash.escapeRegExp) before building the RegExp.',
    taint: {
      sources: JS_SOURCES,
      sanitizers: [/escape(?:Reg(?:Ex|Exp)|StringRegexp|Regex)\w*\s*\(/i],
      sinks: [sink(/(?<![\w$.])(?:new\s+)?RegExp\s*\(/, 'RegExp', { arg: 0 })],
    },
  }),
];

const LOCAL_URL = /^http:\/\/(?:localhost|127\.|0\.0\.0\.0|\[::1\]|[\w.-]+\.(?:local|localhost|internal|test|example|invalid)\b|[\w-]+(?::\d+)?(?:\/|$))/;
const STRING_LITERAL = /^(['"`])(?:(?!\1)[^\\]|\\.)*\1$/;

export const JS_PATTERN_RULES: RuleDef[] = [
  rule('js.weak-hash', 'Weak hash algorithm', {
    languages: langs,
    kind: 'pattern',
    severity: 'medium',
    cwe: ['CWE-328'],
    owasp: 'A02',
    message: 'MD5 and SHA-1 are broken for security purposes.',
    fix: "Use crypto.createHash('sha256'), or bcrypt/argon2/scrypt for passwords.",
    pattern: { view: 'code', either: [/\bcreate(?:Hash|Hmac)\s*\(\s*['"`](?:md4|md5|sha1|RSA-MD5|RSA-SHA1)['"`]/gi] },
  }),
  rule('js.weak-cipher', 'Weak cipher or mode', {
    languages: langs,
    kind: 'pattern',
    severity: 'high',
    cwe: ['CWE-327'],
    owasp: 'A02',
    message: 'crypto.createCipher (no IV), DES, RC4, Blowfish and ECB mode are not safe for confidentiality.',
    fix: "Use crypto.createCipheriv('aes-256-gcm', key, randomIv).",
    pattern: {
      view: 'code',
      either: [/(?<![\w$.])(?:crypto\.)?createCipher\s*\(/g, /\bcreateCipheriv\s*\(\s*['"`](?:des[\w-]*|rc4[\w-]*|bf[\w-]*|blowfish[\w-]*|[\w-]*-ecb)['"`]/gi],
    },
  }),
  rule('js.static-iv', 'Static initialization vector', {
    languages: langs,
    kind: 'pattern',
    severity: 'medium',
    cwe: ['CWE-329'],
    owasp: 'A02',
    message: 'The cipher IV is a constant, which leaks patterns across messages and breaks GCM entirely.',
    fix: 'Generate a fresh IV per message with crypto.randomBytes() and store it with the ciphertext.',
    pattern: {
      either: [/\bcreateCipheriv\s*\(/g],
      when: (m, f) => /^(?:['"`]|Buffer\.(?:from\s*\(\s*['"`[]|alloc\s*\()|new\s+Uint8Array\s*\(\s*(?:\d|\[)|\[)/.test(argsAt(f, m)[2] ?? ''),
    },
  }),
  rule('js.insecure-random', 'Insecure randomness', {
    languages: langs,
    kind: 'pattern',
    severity: 'medium',
    cwe: ['CWE-338'],
    owasp: 'A02',
    message: 'Math.random() is predictable; do not use it for tokens, IDs or secrets.',
    fix: 'Use crypto.randomBytes(), crypto.randomUUID() or crypto.getRandomValues().',
    pattern: { either: [/\bMath\.random\s*\(\s*\)/g], when: (m, f) => securityContext(codeLineAt(f, m.index)), skipTests: true },
  }),
  rule('js.jwt-none-algorithm', 'JWT "none" algorithm accepted', {
    languages: langs,
    kind: 'pattern',
    severity: 'critical',
    cwe: ['CWE-347'],
    owasp: 'A02',
    message: 'Accepting alg "none" lets anyone forge tokens.',
    fix: "Pin the expected algorithm: jwt.verify(token, key, { algorithms: ['HS256'] }).",
    pattern: { view: 'code', either: [/\balgorithms?\s*:\s*\[?[^\]\n]*?['"`]none['"`]/gi] },
  }),
  rule('js.jwt-decode-unverified', 'JWT decoded without verification', {
    languages: langs,
    kind: 'pattern',
    severity: 'medium',
    cwe: ['CWE-347'],
    owasp: 'A07',
    message: 'jwt.decode() does not check the signature; claims read from it can be forged.',
    fix: 'Use jwt.verify() with the signing key before trusting claims.',
    precision: 'low',
    pattern: { either: [/\bjwt\.decode\s*\(/g], fileNot: /\bjwt\.verify\s*\(|\bjwtVerify\s*\(/, skipTests: true },
  }),
  rule('js.jwt-hardcoded-secret', 'Hard-coded JWT secret', {
    languages: langs,
    kind: 'pattern',
    severity: 'high',
    cwe: ['CWE-798'],
    owasp: 'A07',
    message: 'The JWT signing secret is hard-coded; anyone with the source can mint tokens.',
    fix: 'Load the secret from the environment or a secrets manager.',
    pattern: {
      view: 'code',
      either: [/\bjwt\.(?:sign|verify)\s*\((?:[^()'"`]|\([^()]*\)|(['"`])(?:(?!\1)[^\\\n]|\\.)*\1)*?,\s*(['"`])([^'"`\n$\\]{4,})\2\s*[,)]/g],
      focus: 3,
      redact: [3],
      skipTests: true,
    },
  }),
  rule('js.jwt-ignore-expiration', 'JWT expiry ignored', {
    languages: langs,
    kind: 'pattern',
    severity: 'medium',
    cwe: ['CWE-613'],
    owasp: 'A07',
    message: 'Expired tokens are accepted.',
    fix: 'Remove ignoreExpiration: true.',
    pattern: { either: [/\bignoreExpiration\s*:\s*true\b/g], autofix: { find: /ignoreExpiration\s*:\s*true/, replace: 'ignoreExpiration: false' } },
  }),
  rule('js.cors-permissive', 'Permissive CORS policy', {
    languages: langs,
    kind: 'pattern',
    severity: 'low',
    cwe: ['CWE-942'],
    owasp: 'A05',
    message: 'Any origin may call this API.',
    fix: 'List the allowed origins explicitly.',
    precision: 'low',
    pattern: { view: 'code', either: [/\bcors\s*\(\s*\)/g, /Access-Control-Allow-Origin['"`]\s*,\s*['"`]\*['"`]/gi], skipTests: true },
  }),
  rule('js.cors-credentials-any-origin', 'CORS reflects any origin with credentials', {
    languages: langs,
    kind: 'pattern',
    severity: 'high',
    cwe: ['CWE-942'],
    owasp: 'A05',
    message: 'Every origin is allowed together with credentials, so any website can read authenticated responses.',
    fix: 'Allow-list origins when credentials are enabled.',
    pattern: {
      view: 'code',
      either: [
        /\borigin\s*:\s*(?:true|['"`]\*['"`])\s*,[^{}]*?\bcredentials\s*:\s*true/g,
        /\bcredentials\s*:\s*true\s*,[^{}]*?\borigin\s*:\s*(?:true|['"`]\*['"`])/g,
      ],
    },
  }),
  rule('js.cookie-insecure', 'Cookie without Secure or HttpOnly', {
    languages: langs,
    kind: 'pattern',
    severity: 'medium',
    cwe: ['CWE-614', 'CWE-1004'],
    owasp: 'A05',
    message: 'A session or auth cookie is configured without Secure or HttpOnly.',
    fix: 'Set httpOnly: true and secure: true (and sameSite) on session cookies.',
    pattern: { either: [/\b(?:httpOnly|secure)\s*:\s*false\b/g], fileHas: /cookie|session/i, autofix: { find: /\b(httpOnly|secure)\s*:\s*false\b/, replace: '$1: true' } },
  }),
  rule('js.tls-verification-disabled', 'TLS certificate verification disabled', {
    languages: langs,
    kind: 'pattern',
    severity: 'high',
    cwe: ['CWE-295'],
    owasp: 'A02',
    message: 'Certificate verification is turned off, which allows man-in-the-middle attacks.',
    fix: 'Remove rejectUnauthorized: false; trust a private CA with the ca option instead.',
    pattern: {
      view: 'code',
      either: [/\brejectUnauthorized\s*:\s*false\b/g, /\bNODE_TLS_REJECT_UNAUTHORIZED\b['"`]?\]?\s*(?:=|:)\s*['"`]?0/g],
      autofix: { find: /rejectUnauthorized\s*:\s*false/, replace: 'rejectUnauthorized: true' },
    },
  }),
  rule('js.redos', 'Regular expression denial of service', {
    languages: langs,
    kind: 'pattern',
    severity: 'medium',
    cwe: ['CWE-1333'],
    owasp: 'A06',
    message: 'This regular expression has nested quantifiers and can backtrack catastrophically on crafted input.',
    fix: 'Remove the nested quantifier (for example (a+)+ → a+) or bound the input length.',
    pattern: {
      view: 'code',
      either: [
        /(?:[=(,:!&|?[{;]|\breturn|^)\s*(\/(?![*/])(?:[^/\n\\[]|\\.|\[(?:[^\]\n\\]|\\.)*\])+\/[dgimsuyv]*)/gm,
        /\b(?:new\s+)?RegExp\s*\(\s*((['"`])(?:(?!\2)[^\\\n]|\\.)+\2)/g,
      ],
      focus: 1,
      when: (m) => {
        const lit = m[1] ?? '';
        if (lit.startsWith('/')) return catastrophicRegex(lit.slice(1, lit.lastIndexOf('/')));
        return catastrophicRegex(lit.slice(1, -1).replace(/\\\\/g, '\\'));
      },
    },
  }),
  rule('js.eval-dynamic', 'Dynamic code evaluation', {
    languages: langs,
    kind: 'pattern',
    severity: 'medium',
    cwe: ['CWE-95'],
    owasp: 'A03',
    message: 'eval / new Function run a dynamically built string as code.',
    fix: 'Avoid eval; use JSON.parse for data and explicit dispatch for behaviour.',
    precision: 'low',
    pattern: {
      either: [/(?<![\w$.])eval\s*\(/g, /\bnew\s+Function\s*\(/g],
      when: (m, f) => {
        const args = argsAt(f, m);
        return args.length > 0 && !args.every((a) => STRING_LITERAL.test(a) && !a.includes('${'));
      },
      skipTests: true,
    },
  }),
  rule('js.spawn-shell', 'Child process with shell: true', {
    languages: langs,
    kind: 'pattern',
    severity: 'medium',
    cwe: ['CWE-78'],
    owasp: 'A03',
    message: 'shell: true runs the command through /bin/sh, so any interpolated value can inject commands.',
    fix: 'Pass arguments as an array and drop shell: true.',
    pattern: {
      either: [/(?<![\w$])(?:spawn|spawnSync|execFile|execFileSync)\s*\(/g],
      when: (m, f) => argsAt(f, m).some((a) => /\bshell\s*:\s*true\b/.test(a)),
      autofix: { find: /shell\s*:\s*true/, replace: 'shell: false' },
    },
  }),
  rule('js.react-dangerous-html', 'dangerouslySetInnerHTML', {
    languages: langs,
    kind: 'pattern',
    severity: 'medium',
    cwe: ['CWE-79'],
    owasp: 'A03',
    message: 'HTML is injected without React escaping; unsanitized data leads to XSS.',
    fix: 'Sanitize with DOMPurify.sanitize() before passing it to __html, or render text instead.',
    pattern: { either: [/\bdangerouslySetInnerHTML\s*=\s*\{\s*\{\s*__html\s*:\s*(?![`'"]\s*[`'"]\s*\})/g], not: [/sanitize|purify|escape/i] },
  }),
  rule('js.dom-html-sink', 'Unescaped HTML written to the DOM', {
    languages: langs,
    kind: 'pattern',
    severity: 'low',
    cwe: ['CWE-79'],
    owasp: 'A03',
    message: 'A non-constant value is written to innerHTML or document.write.',
    fix: 'Use textContent, or sanitize the HTML with DOMPurify.',
    precision: 'low',
    pattern: {
      either: [/\.(?:innerHTML|outerHTML)\s*\+?=(?!=)\s*(?![`'"]\s*[`'"]\s*;?\s*$)(?=[^;\n]*[\w$])/gm, /\bdocument\.write(?:ln)?\s*\(\s*(?![`'"][ \t]*[`'"]\s*\))/g],
      not: [/sanitize|purify|escape|textContent/i],
      skipTests: true,
    },
  }),
  rule('js.hardcoded-session-secret', 'Hard-coded session secret', {
    languages: langs,
    kind: 'pattern',
    severity: 'high',
    cwe: ['CWE-798'],
    owasp: 'A07',
    message: 'The session or cookie signing secret is hard-coded.',
    fix: 'Load the secret from the environment or a secrets manager.',
    pattern: {
      view: 'code',
      either: [/\b(?:session|cookieSession|expressSession)\s*\(\s*\{[^}]*?\bsecret\s*:\s*(['"`])([^'"`\n$\\]{4,})\1/g, /\bcookieParser\s*\(\s*(['"`])([^'"`\n$\\]{4,})\1/g],
      focus: 2,
      redact: [2],
      skipTests: true,
    },
  }),
  rule('js.sql-string-build', 'SQL built with string concatenation', {
    languages: langs,
    kind: 'pattern',
    severity: 'medium',
    cwe: ['CWE-89'],
    owasp: 'A03',
    message: 'A SQL query is built with a template literal or concatenation instead of bind parameters.',
    fix: 'Use placeholders and pass values separately.',
    pattern: {
      either: [/\.(?:query|execute|raw|whereRaw|unsafe|\$queryRawUnsafe|\$executeRawUnsafe)\s*\(\s*(?:`[^`]*\$\{|(['"])[^'"\n]*\1\s*\+\s*[\w$])/g],
      when: (m, f) => /\b(?:select|insert|update|delete|from|where|values|order\s+by)\b/i.test(f.text.slice(m.index, m.index + 400)),
    },
  }),
  rule('js.insecure-http-url', 'Plain-HTTP request', {
    languages: langs,
    kind: 'pattern',
    severity: 'low',
    cwe: ['CWE-319'],
    owasp: 'A02',
    message: 'A request is sent over unencrypted HTTP to a remote host.',
    fix: 'Use https://.',
    pattern: {
      view: 'code',
      either: [/\b(?:fetch|axios(?:\.\w+)?|got|https?\.(?:get|request)|needle\.\w+|superagent\.\w+)\s*\(\s*['"`](http:\/\/[^'"`\s]+)/g],
      focus: 1,
      when: (m) => !LOCAL_URL.test(m[1] ?? ''),
      skipTests: true,
    },
  }),
  rule('js.node-serialize', 'Unsafe deserialization', {
    languages: langs,
    kind: 'pattern',
    severity: 'critical',
    cwe: ['CWE-502'],
    owasp: 'A08',
    message: 'node-serialize / serialize-to-js unserialize() executes functions embedded in the payload.',
    fix: 'Use JSON.parse for untrusted data.',
    pattern: {
      view: 'code',
      either: [/\brequire\s*\(\s*['"`](?:node-serialize|serialize-to-js|funcster)['"`]\s*\)/g, /\bfrom\s+['"`](?:node-serialize|serialize-to-js|funcster)['"`]/g],
    },
  }),
  rule('js.vm-not-sandbox', 'node:vm used as a sandbox', {
    languages: langs,
    kind: 'pattern',
    severity: 'medium',
    cwe: ['CWE-693'],
    owasp: 'A04',
    message: 'The node:vm module is not a security boundary; code can escape the context.',
    fix: 'Run untrusted code in a separate process or isolate (isolated-vm, a worker with no privileges).',
    precision: 'low',
    pattern: { either: [/\bvm\.(?:runInNewContext|runInContext|createContext)\s*\(/g, /\bnew\s+vm\.Script\s*\(/g], skipTests: true },
  }),
  rule('js.deprecated-buffer', 'Deprecated Buffer constructor', {
    languages: langs,
    kind: 'pattern',
    severity: 'low',
    cwe: ['CWE-908'],
    owasp: 'A06',
    message: 'new Buffer() can return uninitialized memory and is deprecated.',
    fix: 'Use Buffer.from() or Buffer.alloc().',
    pattern: { either: [/\bnew\s+Buffer\s*\(/g], autofix: { find: /\bnew\s+Buffer\s*\(/, replace: 'Buffer.from(' } },
  }),
  rule('js.security-header-disabled', 'Security header disabled', {
    languages: langs,
    kind: 'pattern',
    severity: 'low',
    cwe: ['CWE-693'],
    owasp: 'A05',
    message: 'Helmet protection is switched off for this header.',
    fix: 'Configure the header instead of disabling it.',
    pattern: { either: [/\b(?:contentSecurityPolicy|frameguard|hsts|strictTransportSecurity|noSniff|xContentTypeOptions)\s*:\s*false\b/g], fileHas: /\bhelmet\b/ },
  }),
  rule('js.postmessage-wildcard', 'postMessage to any origin', {
    languages: langs,
    kind: 'pattern',
    severity: 'medium',
    cwe: ['CWE-345'],
    owasp: 'A04',
    message: "postMessage(…, '*') sends data to whatever origin the target window has.",
    fix: 'Pass the exact target origin.',
    pattern: { either: [/\.postMessage\s*\(/g], when: (m, f) => /^['"`]\*['"`]$/.test(argsAt(f, m)[1] ?? '') },
  }),
  rule('js.message-origin-unchecked', 'Message handler without origin check', {
    languages: langs,
    kind: 'pattern',
    severity: 'medium',
    cwe: ['CWE-345'],
    owasp: 'A04',
    message: 'A window message listener does not check event.origin, so any page can send it commands.',
    fix: 'Return early unless event.origin is an expected origin.',
    pattern: { view: 'code', either: [/\b(?:window\.|self\.)?addEventListener\s*\(\s*['"`]message['"`]/g, /\b(?:window|self)\.onmessage\s*=/g], fileNot: /\.origin\b/, skipTests: true },
  }),
  rule('js.timing-unsafe-compare', 'Timing-unsafe secret comparison', {
    languages: langs,
    kind: 'pattern',
    severity: 'low',
    cwe: ['CWE-208'],
    owasp: 'A02',
    message: 'Secrets compared with === leak timing information.',
    fix: 'Use crypto.timingSafeEqual() on equal-length buffers.',
    precision: 'low',
    pattern: {
      either: [/(?<![\w$])[\w$.]*(?:[sS]ecret|[sS]ignature|[hH]mac|[dD]igest|[aA]piKey|[tT]oken)\s*[!=]==?\s*(?!null\b|undefined\b|true\b|false\b|['"`]|\d|typeof\b)[A-Za-z_$][\w$.]*/g],
      not: [/timingSafeEqual|\.length\s*[!=]==|typeof|\.(?:type|kind)\b/],
      skipTests: true,
    },
  }),
  rule('js.weak-pbkdf2', 'Too few PBKDF2 iterations', {
    languages: langs,
    kind: 'pattern',
    severity: 'medium',
    cwe: ['CWE-916'],
    owasp: 'A02',
    message: 'PBKDF2 with fewer than 100,000 iterations is cheap to brute-force.',
    fix: 'Use at least 600,000 iterations for PBKDF2-SHA256, or switch to argon2/scrypt.',
    pattern: {
      either: [/\bpbkdf2(?:Sync)?\s*\(/g],
      when: (m, f) => {
        const it = argsAt(f, m)[2] ?? '';
        return /^\d[\d_]*$/.test(it) && Number(it.replace(/_/g, '')) < 100_000;
      },
    },
  }),
  rule('js.weak-rsa-key', 'RSA key too short', {
    languages: langs,
    kind: 'pattern',
    severity: 'high',
    cwe: ['CWE-326'],
    owasp: 'A02',
    message: 'RSA keys shorter than 2048 bits can be factored.',
    fix: 'Use modulusLength: 2048 or more (3072 recommended).',
    pattern: { either: [/\bmodulusLength\s*:\s*(\d+)/g], focus: 1, when: (m) => Number(m[1]) < 2048 },
  }),
  rule('js.sensitive-logging', 'Sensitive data written to logs', {
    languages: langs,
    kind: 'pattern',
    severity: 'low',
    cwe: ['CWE-532'],
    owasp: 'A09',
    message: 'A password, secret or token is passed to a logger.',
    fix: 'Log an identifier or a redacted value instead.',
    pattern: {
      either: [
        /\b(?:console\.(?:log|info|debug|warn|error)|logger\.(?:info|debug|warn|error|log|trace)|log\.(?:info|debug|warn|error))\s*\([^)\n]*?(?<![\w$])(?:[\w$]+\.)?(?:password|passwd|secret|apiKey|api_key|accessToken|refreshToken|privateKey|creditCard|cardNumber|ssn)\b/gi,
      ],
      skipTests: true,
    },
  }),
  rule('js.angular-bypass-sanitizer', 'Angular sanitizer bypassed', {
    languages: langs,
    kind: 'pattern',
    severity: 'medium',
    cwe: ['CWE-79'],
    owasp: 'A03',
    message: 'bypassSecurityTrust* disables Angular sanitization for a dynamic value.',
    fix: 'Sanitize the value first, or avoid bypassing the sanitizer.',
    pattern: { either: [/\.bypassSecurityTrust(?:Html|Script|Style|Url|ResourceUrl)\s*\(\s*(?![`'"][ \t]*[`'"]\s*\))/g] },
  }),
  rule('js.weak-tls-version', 'Outdated TLS version allowed', {
    languages: langs,
    kind: 'pattern',
    severity: 'medium',
    cwe: ['CWE-326'],
    owasp: 'A02',
    message: 'SSLv3, TLS 1.0 and TLS 1.1 are deprecated and vulnerable.',
    fix: "Use minVersion: 'TLSv1.2' or newer.",
    pattern: { view: 'code', either: [/\bsecureProtocol\s*:\s*['"`](?:SSLv3|TLSv1|TLSv1_1)_method['"`]/g, /\bminVersion\s*:\s*['"`](?:TLSv1|TLSv1\.1)['"`]/g] },
  }),
  rule('js.xxe', 'XML external entities enabled', {
    languages: langs,
    kind: 'pattern',
    severity: 'high',
    cwe: ['CWE-611'],
    owasp: 'A05',
    message: 'The XML parser expands external entities (noent: true).',
    fix: 'Remove noent: true.',
    pattern: { either: [/\bnoent\s*:\s*true\b/g], autofix: { find: /noent\s*:\s*true/, replace: 'noent: false' } },
  }),
  rule('js.mongo-where', 'MongoDB $where with dynamic code', {
    languages: langs,
    kind: 'pattern',
    severity: 'high',
    cwe: ['CWE-943'],
    owasp: 'A03',
    message: '$where runs JavaScript on the database server; building it dynamically allows injection.',
    fix: 'Replace $where with standard query operators.',
    pattern: { view: 'code', either: [/['"]?\$where['"]?\s*:\s*(?:`[^`]*\$\{|(['"])[^'"\n]*\1\s*\+|[A-Za-z_$][\w$.]*\s*[,}+])/g] },
  }),
];

export const JS_RULES: RuleDef[] = [...JS_TAINT_RULES, ...JS_PATTERN_RULES];
export const JS_TAINT_RULE_IDS = new Set(JS_TAINT_RULES.map((r) => r.id));
