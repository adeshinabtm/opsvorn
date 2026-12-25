// Heuristic user-agent parsing for the user_agent_parser processor: browser, operating system and
// device families with major versions, plus bot detection. Rules are ordered from the most to the
// least specific token, since most browsers also claim to be Mozilla, Safari and Chrome.

export interface UserAgentDetails {
  browser: { family: string; version: string | null };
  os: { family: string; version: string | null };
  device: { family: string; category: 'desktop' | 'mobile' | 'tablet' | 'bot' | 'other' };
  bot: boolean;
}

type Rule = [RegExp, string];

const BOTS: Rule[] = [
  [/Googlebot(?:-[A-Za-z]+)?\/([\d.]+)/, 'Googlebot'],
  [/bingbot\/([\d.]+)/i, 'Bingbot'],
  [/DuckDuckBot\/([\d.]+)/i, 'DuckDuckBot'],
  [/YandexBot\/([\d.]+)/, 'YandexBot'],
  [/Baiduspider\/?([\d.]*)/i, 'Baiduspider'],
  [/facebookexternalhit\/([\d.]+)/i, 'Facebook'],
  [/Slackbot(?:-LinkExpanding)?\s?([\d.]*)/i, 'Slackbot'],
  [/Twitterbot\/([\d.]+)/i, 'Twitterbot'],
  [/HeadlessChrome\/([\d.]+)/, 'HeadlessChrome'],
  [/\bcurl\/([\d.]+)/i, 'curl'],
  [/\bWget\/([\d.]+)/i, 'Wget'],
  [/python-requests\/([\d.]+)/i, 'Python Requests'],
  [/aiohttp\/([\d.]+)/i, 'aiohttp'],
  [/Go-http-client\/([\d.]+)/i, 'Go HTTP client'],
  [/okhttp\/([\d.]+)/i, 'OkHttp'],
  [/axios\/([\d.]+)/i, 'axios'],
  [/node-fetch\/?([\d.]*)/i, 'node-fetch'],
  [/PostmanRuntime\/([\d.]+)/i, 'Postman'],
  [/\bk6\/([\d.]+)/i, 'k6'],
  [/Apache-HttpClient\/([\d.]+)/i, 'Apache HttpClient'],
  [/\bJava\/([\d.]+)/, 'Java'],
  [/Opsvorn(?:-[A-Za-z]+)?\/([\d.]+)/, 'Opsvorn'],
];

const GENERIC_BOT = /bot\b|crawler|spider|crawling|slurp|scraper|monitor|uptime|pingdom|preview|headless|httpclient|libwww|^$/i;

const BROWSERS: Rule[] = [
  [/(?:Edg|Edge|EdgA|EdgiOS)\/([\d.]+)/, 'Edge'],
  [/(?:OPR|Opera)\/([\d.]+)/, 'Opera'],
  [/SamsungBrowser\/([\d.]+)/, 'Samsung Internet'],
  [/YaBrowser\/([\d.]+)/, 'Yandex Browser'],
  [/Vivaldi\/([\d.]+)/, 'Vivaldi'],
  [/UCBrowser\/([\d.]+)/, 'UC Browser'],
  [/(?:Firefox|FxiOS)\/([\d.]+)/, 'Firefox'],
  [/CriOS\/([\d.]+)/, 'Chrome Mobile iOS'],
  [/Chrome\/([\d.]+) Mobile/, 'Chrome Mobile'],
  [/(?:Chrome|Chromium)\/([\d.]+)/, 'Chrome'],
  [/Version\/([\d.]+).*Mobile.*Safari/, 'Mobile Safari'],
  [/Version\/([\d.]+).*Safari/, 'Safari'],
  [/MSIE ([\d.]+)/, 'IE'],
  [/Trident\/.*rv:([\d.]+)/, 'IE'],
];

const OSES: Array<[RegExp, string, (m: RegExpExecArray) => string | null]> = [
  [/Windows NT ([\d.]+)/, 'Windows', (m) => ({ '10.0': '10', '6.3': '8.1', '6.2': '8', '6.1': '7', '6.0': 'Vista', '5.1': 'XP' })[m[1]!] ?? m[1]!],
  [/(?:iPhone|iPad|iPod).*? OS (\d+(?:_\d+)*)/, 'iOS', (m) => m[1]!.replace(/_/g, '.')],
  [/Android ([\d.]+)/, 'Android', (m) => m[1]!],
  [/CrOS [\w]+ ([\d.]+)/, 'Chrome OS', (m) => m[1]!],
  [/Mac OS X (\d+(?:[_.]\d+)*)/, 'macOS', (m) => m[1]!.replace(/_/g, '.')],
  [/Macintosh/, 'macOS', () => null],
  [/Ubuntu/, 'Ubuntu', () => null],
  [/Linux/, 'Linux', () => null],
  [/FreeBSD/, 'FreeBSD', () => null],
];

const major = (v: string | null | undefined) => (v ? (v.split('.')[0] ?? null) : null);

/** Parses a User-Agent header (unknown parts come back as family "Other"). */
export function parseUserAgent(ua: string): UserAgentDetails {
  const s = ua.slice(0, 1024);
  let browser: UserAgentDetails['browser'] = { family: 'Other', version: null };
  let bot = false;
  for (const [re, family] of BOTS) {
    const m = re.exec(s);
    if (m) {
      browser = { family, version: major(m[1]) || null };
      bot = true;
      break;
    }
  }
  if (!bot) {
    for (const [re, family] of BROWSERS) {
      const m = re.exec(s);
      if (m) {
        browser = { family, version: major(m[1]) };
        break;
      }
    }
    if (browser.family === 'Other' && GENERIC_BOT.test(s)) bot = true;
  }

  let os: UserAgentDetails['os'] = { family: 'Other', version: null };
  for (const [re, family, version] of OSES) {
    const m = re.exec(s);
    if (m) {
      os = { family, version: version(m) };
      break;
    }
  }

  let device: UserAgentDetails['device'];
  if (bot) device = { family: 'Spider', category: 'bot' };
  else if (/iPad/.test(s)) device = { family: 'iPad', category: 'tablet' };
  else if (/iPhone|iPod/.test(s)) device = { family: 'iPhone', category: 'mobile' };
  else if (/Android/.test(s)) device = /Mobile/.test(s) ? { family: 'Android', category: 'mobile' } : { family: 'Android', category: 'tablet' };
  else if (/Mobile|Windows Phone|BlackBerry/.test(s)) device = { family: 'Mobile', category: 'mobile' };
  else if (os.family !== 'Other' || browser.family !== 'Other') device = { family: 'Desktop', category: 'desktop' };
  else device = { family: 'Other', category: 'other' };

  return { browser, os, device, bot };
}
