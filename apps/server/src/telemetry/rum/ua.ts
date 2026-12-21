// A small user-agent parser for RUM sessions: browser name and version, OS and device type.
// It recognizes the browsers and platforms that make up nearly all real traffic; anything else is
// reported as "Other" rather than guessed.
import type { RumDevice } from '../../shared/rum';

export interface UserAgentInfo {
  browser: string;
  /** Major version ("120"), or major.minor for Safari and IE ("17.2"). */
  browserVersion: string | null;
  os: string;
  osVersion: string | null;
  device: RumDevice;
}

const BOT_RE = /(?<!cu)bot\b|bot\/|crawl|spider|slurp|mediapartners|facebookexternalhit|embedly|quora link preview|bingpreview|lighthouse|pagespeed|gtmetrix|pingdom|uptimerobot|statuscake|headlesschrome|phantomjs|python-requests|curl\/|wget\/|go-http-client|okhttp|axios\/|node-fetch|java\//i;

/** [browser, pattern capturing the version]; the first match wins, so order matters. */
const BROWSERS: Array<[string, RegExp]> = [
  ['Headless Chrome', /HeadlessChrome\/([\d.]+)/],
  ['Edge', /Edg(?:e|A|iOS)?\/([\d.]+)/],
  ['Opera', /(?:OPR|OPiOS|Opera)[/ ]([\d.]+)/],
  ['Samsung Internet', /SamsungBrowser\/([\d.]+)/],
  ['Yandex', /YaBrowser\/([\d.]+)/],
  ['UC Browser', /UCBrowser\/([\d.]+)/],
  ['Vivaldi', /Vivaldi\/([\d.]+)/],
  ['Firefox', /(?:Firefox|FxiOS)\/([\d.]+)/],
  ['Chrome', /CriOS\/([\d.]+)/],
  ['Chrome WebView', /; wv\).*Chrome\/([\d.]+)/],
  ['Chromium', /Chromium\/([\d.]+)/],
  ['Chrome', /Chrome\/([\d.]+)/],
  ['Internet Explorer', /(?:MSIE |Trident\/.*rv:)([\d.]+)/],
  ['Safari', /Version\/([\d.]+).*Safari\//],
  ['Safari WebView', /AppleWebKit\/[\d.]+ \(KHTML, like Gecko\) Mobile\/\w+/],
];

const WINDOWS_VERSIONS: Record<string, string> = {
  '10.0': '10',
  '6.3': '8.1',
  '6.2': '8',
  '6.1': '7',
  '6.0': 'Vista',
  '5.2': 'XP',
  '5.1': 'XP',
};

function shortVersion(v: string | undefined, keepMinor: boolean): string | null {
  if (!v) return null;
  const [major, minor] = v.replace(/_/g, '.').split('.');
  if (!major || !/^\d+$/.test(major)) return null;
  return keepMinor && minor && minor !== '0' && /^\d+$/.test(minor) ? `${major}.${minor}` : major;
}

function parseOs(ua: string): { os: string; osVersion: string | null } {
  let m: RegExpMatchArray | null;
  if ((m = ua.match(/Windows Phone(?: OS)? ([\d.]+)/))) return { os: 'Windows Phone', osVersion: shortVersion(m[1], true) };
  if ((m = ua.match(/Windows NT ([\d.]+)/))) return { os: 'Windows', osVersion: WINDOWS_VERSIONS[m[1]!] ?? m[1]! };
  if (/Windows/.test(ua)) return { os: 'Windows', osVersion: null };
  if ((m = ua.match(/iPad.*? OS ([\d_]+)/))) return { os: 'iPadOS', osVersion: shortVersion(m[1], true) };
  if ((m = ua.match(/(?:iPhone|iPod).*? OS ([\d_]+)/))) return { os: 'iOS', osVersion: shortVersion(m[1], true) };
  if (/iPhone|iPod/.test(ua)) return { os: 'iOS', osVersion: null };
  if ((m = ua.match(/Android[ /]?([\d.]+)?/))) return { os: 'Android', osVersion: shortVersion(m[1], false) };
  if (/CrOS/.test(ua)) return { os: 'ChromeOS', osVersion: null };
  if ((m = ua.match(/Mac OS X ([\d_.]+)/))) return { os: 'macOS', osVersion: shortVersion(m[1], true) };
  if (/Macintosh/.test(ua)) return { os: 'macOS', osVersion: null };
  if (/Linux|X11/.test(ua)) return { os: 'Linux', osVersion: null };
  return { os: 'Other', osVersion: null };
}

function parseDevice(ua: string, os: string, bot: boolean): RumDevice {
  if (bot) return 'bot';
  if (/iPad|Tablet|PlayBook|Silk|Kindle|Nexus (7|9|10)\b/i.test(ua) || (os === 'Android' && !/Mobile/.test(ua))) return 'tablet';
  if (/Mobi|iPhone|iPod|Windows Phone|BlackBerry|BB10|Opera Mini|IEMobile/i.test(ua)) return 'mobile';
  if (['Windows', 'macOS', 'Linux', 'ChromeOS'].includes(os)) return 'desktop';
  return 'other';
}

export function parseUserAgent(input: string | null | undefined): UserAgentInfo {
  const ua = String(input ?? '').slice(0, 1000);
  if (!ua.trim()) return { browser: 'Other', browserVersion: null, os: 'Other', osVersion: null, device: 'other' };
  const bot = BOT_RE.test(ua);
  let browser = bot ? 'Bot' : 'Other';
  let browserVersion: string | null = null;
  for (const [name, re] of BROWSERS) {
    const m = ua.match(re);
    if (!m) continue;
    browser = name;
    browserVersion = shortVersion(m[1], name === 'Safari' || name === 'Internet Explorer');
    break;
  }
  const { os, osVersion } = parseOs(ua);
  return { browser, browserVersion, os, osVersion, device: parseDevice(ua, os, bot) };
}
