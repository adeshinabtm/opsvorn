// Service-specific mappings of Azure resource logs: App Service, Functions, AKS, Azure SQL, Key
// Vault, Application Gateway, Front Door/CDN and NSG flow logs. Each handler sets message, status,
// host/service and the standard attributes (`http.*`, `network.*`, `duration` in ms, `usr.*`,
// `error.*`, `db.*`); everything else in `properties` stays as attributes.
import type { LogInput } from '../types';
import { type LogDraft, consume, dash, envelopeStatus, genericFill, setStd, takeString } from './draft';
import { azureLevel, bool, httpStatusLevel, num, type Obj, objectOf, str } from './util';

export type CategoryHandler = (d: LogDraft) => void;

// ------------------------------------------------------------------------------- App Service

const appServiceHttp: CategoryHandler = (d) => {
  const p = d.p;
  const method = p.str('CsMethod');
  const stem = p.str('CsUriStem') ?? '/';
  const query = dash(p.str('CsUriQuery'));
  const path = query ? `${stem}?${query}` : stem;
  const status = p.num('ScStatus');
  const took = p.num('TimeTaken');
  const host = dash(p.str('CsHost'));
  const port = p.num('SPort');
  d.log.message = [method, path, status, took !== null ? `${took}ms` : null].filter((x) => x !== null && x !== '').join(' ');
  d.log.status = httpStatusLevel(status) ?? 'info';
  d.log.host = p.str('ComputerName');
  setStd(d, 'http.method', method);
  setStd(d, 'http.url', host ? `${port === 80 ? 'http' : 'https'}://${host}${path}` : path);
  setStd(d, 'http.url_details.path', stem);
  setStd(d, 'http.status_code', status);
  setStd(d, 'http.useragent', dash(p.str('UserAgent'))?.replace(/\+/g, ' '));
  setStd(d, 'http.referer', dash(p.str('Referer')));
  setStd(d, 'network.client.ip', dash(p.str('CIp')));
  setStd(d, 'network.bytes_written', p.num('ScBytes'));
  setStd(d, 'network.bytes_read', p.num('CsBytes'));
  setStd(d, 'duration', took);
  consume(d, 'CsMethod', 'CsUriStem', 'CsUriQuery', 'ScStatus', 'TimeTaken', 'CsHost', 'ComputerName', 'UserAgent', 'Referer', 'CIp', 'ScBytes', 'CsBytes');
  for (const k of ['Cookie', 'CsUsername']) if (!dash(d.p.str(k))) consume(d, k);
};

const appServiceConsole: CategoryHandler = (d) => {
  genericFill(d);
  d.log.host = d.p.str('Host') ?? d.f.str('Host');
  setStd(d, 'container.id', d.p.str('ContainerId') ?? d.f.str('containerId'));
  consume(d, 'Host', 'ContainerId');
};

const appServiceApp: CategoryHandler = (d) => {
  d.log.message = takeString(d, 'Message', 'ResultDescription', 'message') ?? '';
  genericFill(d);
  d.log.host = d.p.str('Host', 'WebSiteInstanceId') ?? d.f.str('Host');
  setStd(d, 'logger.name', d.p.str('Logger'));
  setStd(d, 'error.kind', d.p.str('ExceptionClass'));
  setStd(d, 'error.stack', d.p.str('Stacktrace', 'StackTrace'));
  consume(d, 'Host', 'Logger', 'ExceptionClass', 'Stacktrace', 'StackTrace');
};

// ---------------------------------------------------------------------------------- Functions

const functionApp: CategoryHandler = (d) => {
  const p = d.p;
  d.log.message = takeString(d, 'message', 'Message') ?? '';
  genericFill(d);
  d.log.status = azureLevel(p.get('levelId', 'LevelId'), 'dotnet') ?? azureLevel(p.get('level', 'Level')) ?? d.log.status;
  d.log.host = p.str('roleInstance', 'RoleInstance');
  d.log.service = p.str('appName', 'AppName') ?? d.log.service;
  setStd(d, 'error.kind', p.str('exceptionType', 'ExceptionType'));
  setStd(d, 'error.message', p.str('exceptionMessage', 'ExceptionMessage'));
  setStd(d, 'error.stack', p.str('exceptionDetails', 'ExceptionDetails'));
  consume(d, 'roleInstance', 'appName', 'level', 'levelId', 'exceptionType', 'exceptionMessage', 'exceptionDetails');
};

// ---------------------------------------------------------------------------------------- AKS

/** klog's "I0102 15:04:05.000000 …" severity prefix. */
const KLOG: Record<string, LogInput['status']> = { I: 'info', W: 'warn', E: 'error', F: 'critical' };

const aksControlPlane: CategoryHandler = (d) => {
  const line = takeString(d, 'log', 'message');
  if (line) {
    d.log.message = line.trim();
    const m = /^([IWEF])\d{4} \d{2}:\d{2}:\d{2}/.exec(d.log.message);
    d.log.status = (m && KLOG[m[1]!]) || 'info';
  } else {
    genericFill(d);
  }
  setStd(d, 'kubernetes.pod_name', d.p.str('pod'));
};

const aksAudit: CategoryHandler = (d) => {
  const key = d.p.key('log');
  const ev = key ? objectOf(d.p.obj[key]) : null;
  if (!ev) return aksControlPlane(d);
  d.used.add(key!);
  const user = objectOf(ev.user);
  const ref = objectOf(ev.objectRef);
  const code = num(objectOf(ev.responseStatus)?.code);
  const verb = str(ev.verb) ?? 'request';
  const uri = str(ev.requestURI) ?? [str(ref?.resource), str(ref?.namespace), str(ref?.name)].filter(Boolean).join('/');
  const username = str(user?.username);
  d.log.message = `${verb} ${uri}${code !== null ? ` → ${code}` : ''}${username ? ` (${username})` : ''}`;
  d.log.status = code === null ? 'info' : code >= 500 ? 'error' : code === 401 || code === 403 ? 'warn' : 'info';
  const t = Date.parse(str(ev.stageTimestamp) ?? str(ev.requestReceivedTimestamp) ?? '');
  if (Number.isFinite(t)) d.log.timestamp = t;
  d.log.attributes.audit = ev;
  setStd(d, 'usr.name', username);
  setStd(d, 'http.status_code', code);
  setStd(d, 'http.url', str(ev.requestURI));
  setStd(d, 'http.useragent', str(ev.userAgent));
  setStd(d, 'network.client.ip', Array.isArray(ev.sourceIPs) ? str(ev.sourceIPs[0]) : null);
  const ns = str(ref?.namespace);
  if (ns) d.log.tags.kube_namespace = ns.toLowerCase();
};

/** Container Insights rows exported from Log Analytics (ContainerLogV2, and the older ContainerLog). */
const containerLog: CategoryHandler = (d) => {
  const p = d.p;
  const key = p.key('LogMessage', 'LogEntry');
  const raw = key ? p.obj[key] : undefined;
  if (key) d.used.add(key);
  const obj = objectOf(raw);
  if (obj) {
    d.log.message = str(obj.message) ?? str(obj.msg) ?? str(obj.log) ?? JSON.stringify(obj);
    d.log.attributes.log = obj;
    d.log.status = azureLevel(obj.level ?? obj.severity) ?? 'info';
  } else {
    d.log.message = typeof raw === 'string' ? raw.replace(/\s+$/, '') : (str(raw) ?? '');
  }
  const level = azureLevel(p.get('LogLevel'));
  if (level) d.log.status = level;
  d.log.host = p.str('Computer');
  const container = p.str('ContainerName');
  if (container) {
    d.log.service = container;
    d.log.tags.kube_container_name = container.toLowerCase();
  }
  const ns = p.str('PodNamespace');
  if (ns) d.log.tags.kube_namespace = ns.toLowerCase();
  const pod = p.str('PodName');
  if (pod) d.log.tags.pod_name = pod.toLowerCase();
  setStd(d, 'container.id', p.str('ContainerId', 'ContainerID'));
  consume(d, 'Computer', 'ContainerName', 'PodNamespace', 'PodName', 'ContainerId', 'LogLevel', 'TimeGenerated');
  d.log.source = 'azure.containerservice';
};

// ---------------------------------------------------------------------------------- Azure SQL

const sql: CategoryHandler = (d) => {
  const p = d.p;
  const db = p.str('DatabaseName', 'database_name') ?? d.ref?.name ?? null;
  setStd(d, 'db.system', 'mssql');
  setStd(d, 'db.name', db);
  const where = db ? ` in ${db}` : '';
  switch (d.category.toLowerCase()) {
    case 'errors': {
      const n = p.num('error_number');
      d.log.message = takeString(d, 'Message', 'message') ?? `SQL error ${n ?? ''}${where}`.trim();
      const sev = p.num('Severity', 'severity');
      d.log.status = sev === null ? 'error' : sev >= 20 ? 'critical' : sev >= 16 ? 'error' : sev >= 11 ? 'warn' : 'info';
      setStd(d, 'error.kind', n !== null ? `SQL error ${n}` : null);
      return;
    }
    case 'deadlocks':
      d.log.message = `Deadlock${where}`;
      d.log.status = 'error';
      return;
    case 'timeouts':
      d.log.message = `Query timeout${where}`;
      d.log.status = 'error';
      return;
    case 'blocks': {
      const us = p.num('duration', 'duration_d');
      const mode = p.str('lock_mode');
      d.log.message = `Blocked process${mode ? ` (${mode} lock)` : ''}${us !== null ? ` for ${Math.round(us / 1000)}ms` : ''}${where}`;
      d.log.status = 'warn';
      setStd(d, 'duration', us !== null ? us / 1000 : null);
      return;
    }
    case 'sqlsecurityauditevents': {
      const action = p.str('action_name') ?? 'audit';
      const stmt = p.str('statement');
      d.log.message = `${action}${stmt ? `: ${stmt}` : ''}`;
      d.log.status = bool(p.get('succeeded')) === false ? 'warn' : 'info';
      setStd(d, 'usr.name', p.str('server_principal_name'));
      setStd(d, 'network.client.ip', p.str('client_ip'));
      setStd(d, 'db.statement', stmt);
      return;
    }
    default:
      genericFill(d);
  }
};

// ---------------------------------------------------------------------------------- Key Vault

const keyVault: CategoryHandler = (d) => {
  const p = d.p;
  const code = p.num('httpStatusCode');
  const op = d.f.str('operationName') ?? 'request';
  const target = p.str('id');
  const result = d.f.str('resultSignature');
  d.log.message = `${op}${target ? ` ${target}` : ''} → ${[code, result].filter((x) => x !== null).join(' ') || d.f.str('resultType') || '?'}`;
  d.log.status = httpStatusLevel(code) ?? envelopeStatus(d) ?? 'info';
  setStd(d, 'http.status_code', code);
  setStd(d, 'http.url', p.str('requestUri'));
  setStd(d, 'http.useragent', p.str('clientInfo'));
  consume(d, 'httpStatusCode', 'requestUri', 'clientInfo');
};

// ------------------------------------------------------------------- Application Gateway / WAF

const appGatewayAccess: CategoryHandler = (d) => {
  const p = d.p;
  const method = p.str('httpMethod');
  const uri = p.str('originalRequestUriWithArgs', 'requestUri') ?? '/';
  const host = p.str('originalHost', 'host');
  const status = p.num('httpStatus');
  const seconds = p.num('timeTaken');
  const ms = seconds !== null ? Math.round(seconds * 1000 * 1000) / 1000 : null;
  d.log.message = [method, uri, status, ms !== null ? `${ms}ms` : null].filter((x) => x !== null && x !== '').join(' ');
  d.log.status = httpStatusLevel(status) ?? 'info';
  d.log.host = p.str('instanceId');
  setStd(d, 'http.method', method);
  setStd(d, 'http.url', host ? `${p.str('sslEnabled') === 'on' ? 'https' : 'http'}://${host}${uri}` : uri);
  setStd(d, 'http.status_code', status);
  setStd(d, 'http.version', p.str('httpVersion'));
  setStd(d, 'http.useragent', dash(p.str('userAgent')));
  setStd(d, 'network.client.ip', p.str('clientIP', 'clientIp'));
  setStd(d, 'network.client.port', p.num('clientPort'));
  setStd(d, 'network.bytes_written', p.num('sentBytes'));
  setStd(d, 'network.bytes_read', p.num('receivedBytes'));
  setStd(d, 'duration', ms);
  consume(d, 'httpMethod', 'originalRequestUriWithArgs', 'httpStatus', 'timeTaken', 'httpVersion', 'userAgent', 'clientIP', 'clientPort', 'sentBytes', 'receivedBytes');
};

const WAF_BLOCK = /^(block|blocked|deny|denied)$/i;

const firewall: CategoryHandler = (d) => {
  const p = d.p;
  const action = p.str('action') ?? 'Matched';
  const rule = p.str('ruleName', 'ruleId');
  const what = p.str('message') ?? str(objectOf(p.get('details'))?.message);
  const uri = p.str('requestUri');
  d.log.message = `WAF ${action}${rule ? ` rule ${rule}` : ''}${what ? `: ${what}` : ''}${uri && !what ? ` ${uri}` : ''}`;
  d.log.status = WAF_BLOCK.test(action) ? 'warn' : 'info';
  if (p.key('message')) d.used.add(p.key('message')!);
  setStd(d, 'network.client.ip', p.str('clientIp', 'clientIP'));
  setStd(d, 'network.client.port', p.num('clientPort'));
  setStd(d, 'http.url', uri);
};

// ------------------------------------------------------------------------------ Front Door/CDN

const frontDoorAccess: CategoryHandler = (d) => {
  const p = d.p;
  const method = p.str('httpMethod');
  const uri = p.str('requestUri') ?? '/';
  const status = p.num('httpStatusCode');
  const seconds = p.num('timeTaken');
  const ms = seconds !== null ? Math.round(seconds * 1000 * 1000) / 1000 : null;
  d.log.message = [method, uri, status, ms !== null ? `${ms}ms` : null].filter((x) => x !== null && x !== '').join(' ');
  d.log.status = status === 0 ? 'error' : (httpStatusLevel(status) ?? 'info');
  setStd(d, 'http.method', method);
  setStd(d, 'http.url', uri);
  setStd(d, 'http.status_code', status);
  setStd(d, 'http.version', p.str('httpVersion'));
  setStd(d, 'http.useragent', dash(p.str('userAgent')));
  setStd(d, 'http.referer', dash(p.str('referer', 'referrer')));
  setStd(d, 'network.client.ip', p.str('clientIp', 'clientIP'));
  setStd(d, 'network.client.port', p.num('clientPort'));
  setStd(d, 'network.bytes_written', p.num('responseBytes'));
  setStd(d, 'network.bytes_read', p.num('requestBytes'));
  setStd(d, 'duration', ms);
  consume(d, 'httpMethod', 'requestUri', 'httpStatusCode', 'timeTaken', 'httpVersion', 'userAgent', 'referer', 'referrer', 'clientIp', 'clientPort', 'responseBytes', 'requestBytes');
};

const frontDoorProbe: CategoryHandler = (d) => {
  const p = d.p;
  const status = p.num('httpStatusCode');
  const result = p.str('result');
  d.log.message = `Health probe ${p.str('httpVerb') ?? ''} ${p.str('probeURL') ?? ''} → ${status ?? ''} ${result ?? ''}`.replace(/\s+/g, ' ').trim();
  d.log.status = result && !/^success/i.test(result) ? 'warn' : 'info';
  setStd(d, 'http.status_code', status);
  setStd(d, 'duration', p.num('totalLatencyMilliseconds'));
};

// ----------------------------------------------------------------------------- NSG flow logs

/** Flow tuples of one NSG flow-log record (v1 and v2) beyond which a record is cut. */
export const MAX_FLOW_TUPLES = 2000;

const PROTOCOLS: Record<string, string> = { T: 'tcp', U: 'udp' };

/** Expands an NSG flow-log record into one log per flow tuple. */
export function nsgFlowLogs(d: LogDraft): { logs: LogInput[]; dropped: number } {
  const logs: LogInput[] = [];
  let dropped = 0;
  const groups = d.p.get('flows');
  const baseAttrs = d.log.attributes;
  if (!Array.isArray(groups)) return { logs, dropped };
  for (const g of groups) {
    const group = objectOf(g);
    const rule = str(group?.rule);
    for (const m of Array.isArray(group?.flows) ? group!.flows : []) {
      const mac = str(objectOf(m)?.mac);
      const tuples = objectOf(m)?.flowTuples;
      for (const t of Array.isArray(tuples) ? tuples : []) {
        if (typeof t !== 'string') continue;
        if (logs.length >= MAX_FLOW_TUPLES) {
          dropped++;
          continue;
        }
        const [ts, src, dst, sport, dport, proto, dir, decision, state, pktsOut, bytesOut, pktsIn, bytesIn] = t.split(',');
        const allowed = decision === 'A';
        const protocol = PROTOCOLS[proto ?? ''] ?? proto ?? '';
        const attrs: Obj = {
          azure: baseAttrs.azure,
          rule,
          mac,
          flow_state: state || undefined,
          network: {
            client: { ip: src, port: num(sport) ?? undefined },
            destination: { ip: dst, port: num(dport) ?? undefined },
            protocol,
            direction: dir === 'I' ? 'inbound' : dir === 'O' ? 'outbound' : dir,
            decision: allowed ? 'allow' : 'deny',
            packets_sent: num(pktsOut) ?? undefined,
            bytes_written: num(bytesOut) ?? undefined,
            packets_received: num(pktsIn) ?? undefined,
            bytes_read: num(bytesIn) ?? undefined,
          },
        };
        const seconds = num(ts);
        logs.push({
          ...d.log,
          timestamp: seconds !== null ? seconds * 1000 : d.log.timestamp,
          status: 'info',
          message: `${allowed ? 'Allowed' : 'Denied'} ${protocol} ${src}:${sport} → ${dst}:${dport}${rule ? ` (${rule})` : ''}`,
          attributes: JSON.parse(JSON.stringify(attrs)) as Obj,
          tags: { ...d.log.tags },
        });
      }
    }
  }
  return { logs, dropped };
}

// ------------------------------------------------------------------------------------ routing

const BY_CATEGORY: Record<string, CategoryHandler> = {
  appservicehttplogs: appServiceHttp,
  appserviceconsolelogs: appServiceConsole,
  appserviceapplogs: appServiceApp,
  functionapplogs: functionApp,
  'kube-audit': aksAudit,
  'kube-audit-admin': aksAudit,
  containerlogv2: containerLog,
  containerlog: containerLog,
  applicationgatewayaccesslog: appGatewayAccess,
  applicationgatewayfirewalllog: firewall,
  frontdooraccesslog: frontDoorAccess,
  azurecdnaccesslog: frontDoorAccess,
  frontdoorwebapplicationfirewalllog: firewall,
  frontdoorhealthprobelog: frontDoorProbe,
};

/** The handler for a record, by category and resource provider (null: generic mapping). */
export function categoryHandler(category: string, provider: string | null): CategoryHandler | null {
  const c = category.toLowerCase();
  const direct = BY_CATEGORY[c];
  if (direct) return direct;
  if (provider === 'microsoft.containerservice' || /^(kube-|csi-|cluster-autoscaler|cloud-controller-manager|guard$)/.test(c)) return aksControlPlane;
  if (provider === 'microsoft.sql') return sql;
  if (c === 'auditevent' && (provider === 'microsoft.keyvault' || provider === null)) return keyVault;
  return null;
}
