// Command lines often carry passwords. They are masked before anything leaves this machine.
import { basename } from 'node:path';

const MASK = '***';
const SECRET = String.raw`[\w.-]*(?:pass(?:word|wd|phrase)?|pwd|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|account[-_]?key|credentials?|signature|auth)`;
const VALUE = String.raw`(?:"[^"]*"|'[^']*'|[^\s"'&;|]+)`;

const RULES: [RegExp, string][] = [
  // https://user:password@host
  [/(\b[a-z][\w+.-]*:\/\/[^\s/:@]*):[^\s/@]+@/gi, `$1:${MASK}@`],
  // Authorization: Bearer …, Cookie: …, X-Api-Key: …
  [new RegExp(String.raw`\b((?:proxy-)?authorization|(?:set-)?cookie|${SECRET})(\s*:\s*)[^"'\n]+`, 'gi'), `$1$2${MASK}`],
  // PASSWORD=…, --token=…, ?api_key=…
  [new RegExp(String.raw`(^|[\s"'?&;,-])(${SECRET})=${VALUE}`, 'gi'), `$1$2=${MASK}`],
  // --password …
  [new RegExp(String.raw`(^|[\s"'])(--?${SECRET})(\s+)(?!-)${VALUE}`, 'gi'), `$1$2$3${MASK}`],
  // openssl's pass:…
  [/\b(pass:)[^\s"']+/g, `$1${MASK}`],
  [/\b(bearer|basic)\s+[\w+/=.-]{8,}/gi, `$1 ${MASK}`],
  // Tokens that show what they are.
  [/\beyJ[\w-]{8,}\.[\w-]+\.[\w-]*/g, MASK],
  [/\b(?:gh[pousr]_|github_pat_|glpat-|xox[abeprs]-|sk[-_](?:live|test|proj|ant)[-_]|rk_live_|vgl_|dckr_pat_|npm_|pypi-|hf_)[\w-]{8,}/g, MASK],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, MASK],
];

/** Programs whose short options carry a password. */
const SHORT: [RegExp, RegExp, string][] = [
  [/^(mysql|mysqldump|mysqladmin|mariadb|mariadb-dump|mariadb-admin|mysqlimport)$/, /(^| )-p(?=\S)[^ ]+/, `$1-p${MASK}`],
  [/^sshpass$/, /(^| )-p ?[^ ]+/, `$1-p ${MASK}`],
  [/^(redis-cli|valkey-cli)$/, /(^| )-a [^ ]+/, `$1-a ${MASK}`],
  [/^(curl|wget)$/, /(^| )(-u|--user|--proxy-user|-U) ?([^ :]+):[^ ]+/, `$1$2 $3:${MASK}`],
  [/^(mongo|mongosh|mongodump|docker|podman|ldapsearch|smbclient|net|sqlcmd|psql|isql)$/, /(^| )(-p|-w|-P) (?!-)[^ ]*[^\d :/][^ :/]*(?= |$)/, `$1$2 ${MASK}`],
];

const LONGEST = 4000;

const quoted = (arg: string) => (arg && !/\s/.test(arg) ? arg : arg.includes("'") && !arg.includes('"') ? `"${arg}"` : `'${arg}'`);

/** What was typed to start a program, without its secrets. */
export function commandLine(args: string[]): string {
  let line = args.map(quoted).join(' ').replace(/\s*\n\s*/g, '\n').slice(0, LONGEST * 2);
  // In “env mysql -p…” and “sh -c 'mysql -p…'” the program isn't the first word.
  const words = new Set(line.split(/[\s"';|&()]+/).map((w) => basename(w)));
  for (const [program, option, masked] of SHORT) if ([...words].some((w) => program.test(w))) line = line.replace(new RegExp(option, 'g'), masked);
  for (const [secret, masked] of RULES) line = line.replace(secret, masked);
  return line.length > LONGEST ? `${line.slice(0, LONGEST)}…` : line;
}
