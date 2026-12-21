// Protocol check registry and the zod schemas generated from the declarative specs.
import { z } from 'zod';
import { PROTOCOL_SPECS, validateProtocolConfig, type FieldSpec } from '../../shared/protocols';
import { PROTOCOL_TYPES, type CheckOutcome, type ProtocolType } from '../../shared/types';
import { minecraftCheck, steamCheck } from './games';
import { dockerCheck, ldapCheck } from './infra';
import { ftpCheck, imapCheck, pop3Check, smtpCheck } from './mail';
import { kafkaCheck, mqttCheck, rabbitmqCheck } from './messaging';
import { mongodbCheck, redisCheck } from './nosql';
import { mssqlCheck, mysqlCheck, postgresCheck } from './sql';
import { sshCheck } from './ssh';
import { ntpCheck, radiusCheck, snmpCheck, udpCheck } from './udp';
import type { ProtoCtx } from './util';
import { grpcCheck, websocketCheck } from './web';

export type ProtocolCheck = (config: Record<string, unknown>, ctx: ProtoCtx) => Promise<CheckOutcome>;

export const PROTOCOL_CHECKS: Record<ProtocolType, ProtocolCheck> = {
  grpc: grpcCheck,
  websocket: websocketCheck,
  udp: udpCheck,
  ntp: ntpCheck,
  smtp: smtpCheck,
  imap: imapCheck,
  pop3: pop3Check,
  ssh: sshCheck,
  ftp: ftpCheck,
  ldap: ldapCheck,
  snmp: snmpCheck,
  radius: radiusCheck,
  docker: dockerCheck,
  postgres: postgresCheck,
  mysql: mysqlCheck,
  mssql: mssqlCheck,
  mongodb: mongodbCheck,
  redis: redisCheck,
  kafka: kafkaCheck,
  rabbitmq: rabbitmqCheck,
  mqtt: mqttCheck,
  steam: steamCheck,
  minecraft: minecraftCheck,
};

function fieldSchema(f: FieldSpec, assertion: z.ZodType): z.ZodType {
  switch (f.kind) {
    case 'port':
      return z.number().int().min(1).max(65535);
    case 'number': {
      let n = z.number();
      if (f.min !== undefined) n = n.min(f.min);
      if (f.max !== undefined) n = n.max(f.max);
      return n;
    }
    case 'boolean':
      return z.boolean();
    case 'select': {
      const values = (f.options ?? []).map((o) => o.value);
      return values.length ? z.enum(values as [string, ...string[]]) : z.string();
    }
    case 'keyvalue':
      return z.record(z.string().max(256), z.string().max(8192));
    case 'assertions':
      return z.array(assertion).max(50);
    case 'textarea':
      return z.string().max(20_000);
    default:
      return z.string().max(2048);
  }
}

/** One zod schema per protocol type: field shapes from the spec, conditional rules from `validateProtocolConfig`. */
export function buildProtocolSchemas(assertion: z.ZodType): Record<ProtocolType, z.ZodType> {
  const out = {} as Record<ProtocolType, z.ZodType>;
  for (const type of PROTOCOL_TYPES) {
    const shape: Record<string, z.ZodType> = {};
    for (const f of PROTOCOL_SPECS[type].fields) shape[f.key] = fieldSchema(f, assertion).nullish();
    out[type] = z
      .object(shape)
      .transform((c) => Object.fromEntries(Object.entries(c).filter(([, v]) => v !== null && v !== undefined)) as Record<string, unknown>)
      .superRefine((c, zctx) => {
        const problem = validateProtocolConfig(type, c);
        if (problem) zctx.addIssue({ code: 'custom', message: problem });
      });
  }
  return out;
}
