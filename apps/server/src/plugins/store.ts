// Plugin-wide admin settings (signature policy, trusted publisher keys, private hosts, registries)
// and the sealed per-plugin secret store.
import { z } from 'zod';
import { seal, unseal } from '../auth/seal';
import { getSetting, setSetting, type Ctx } from '../engine/context';
import { isPublicKey, keyIdOf, type TrustedKey } from './package';

export const CONFIG_KEY = 'plugins.config';
export const REGISTRIES_KEY = 'plugins.registries';
const SEAL_PURPOSE = 'plugin-secrets';

export const SAMPLE_REGISTRY_URL = 'builtin:sample';

export interface PluginsConfig {
  /** Install plugins without a signature (or signed by an unknown key) without trusting the key. */
  allowUnsigned: boolean;
  trustedKeys: TrustedKey[];
  /** Hosts or addresses plugins may reach even though they are private (e.g. an internal API). */
  privateHosts: string[];
}

export interface RegistryRef {
  id: string;
  name: string;
  url: string;
}

const trustedKeySchema = z.object({
  id: z.string().max(80).optional(),
  name: z.string().trim().min(1).max(120),
  publicKey: z.string().trim().refine(isPublicKey, 'Must be an ed25519 public key (ed25519:<base64>)'),
});

export const configPatchSchema = z
  .object({
    allowUnsigned: z.boolean().optional(),
    trustedKeys: z.array(trustedKeySchema).max(50).optional(),
    privateHosts: z
      .array(
        z
          .string()
          .trim()
          .toLowerCase()
          .regex(/^[a-z0-9.:[\]-]{1,253}$/, 'Use a host name or IP address'),
      )
      .max(50)
      .optional(),
  })
  .strict();

export const registrySchema = z
  .object({
    id: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9-]{0,39}$/, 'Use lowercase letters, digits and dashes'),
    name: z.string().trim().min(1).max(80),
    url: z
      .string()
      .trim()
      .max(500)
      .refine((u) => u === SAMPLE_REGISTRY_URL || /^https?:\/\//.test(u), 'Must be an http(s) URL to a registry.json'),
  })
  .strict();

export const DEFAULT_REGISTRIES: RegistryRef[] = [{ id: 'sample', name: 'Opsvorn examples', url: SAMPLE_REGISTRY_URL }];

const DEFAULT_CONFIG: PluginsConfig = { allowUnsigned: false, trustedKeys: [], privateHosts: [] };

export async function loadPluginsConfig(ctx: Ctx): Promise<PluginsConfig> {
  const raw = await getSetting<Partial<PluginsConfig>>(ctx.db, CONFIG_KEY, {});
  return {
    allowUnsigned: raw.allowUnsigned === true,
    trustedKeys: Array.isArray(raw.trustedKeys) ? raw.trustedKeys.filter((k) => k && typeof k.publicKey === 'string') : [],
    privateHosts: Array.isArray(raw.privateHosts) ? raw.privateHosts.filter((h): h is string => typeof h === 'string') : [],
  };
}

export async function savePluginsConfig(ctx: Ctx, patch: z.infer<typeof configPatchSchema>): Promise<PluginsConfig> {
  const prev = await loadPluginsConfig(ctx);
  const next: PluginsConfig = {
    allowUnsigned: patch.allowUnsigned ?? prev.allowUnsigned,
    trustedKeys: patch.trustedKeys ? dedupeKeys(patch.trustedKeys.map((k) => ({ id: keyIdOf(k.publicKey), name: k.name, publicKey: k.publicKey }))) : prev.trustedKeys,
    privateHosts: patch.privateHosts ? [...new Set(patch.privateHosts)] : prev.privateHosts,
  };
  await setSetting(ctx.db, CONFIG_KEY, next);
  return next;
}

function dedupeKeys(keys: TrustedKey[]): TrustedKey[] {
  const seen = new Set<string>();
  return keys.filter((k) => !seen.has(k.id) && seen.add(k.id));
}

/** Adds a publisher key to the trusted list (an admin approved it while installing). */
export async function trustKey(ctx: Ctx, key: TrustedKey): Promise<void> {
  const cfg = await loadPluginsConfig(ctx);
  if (cfg.trustedKeys.some((k) => k.id === key.id)) return;
  await setSetting(ctx.db, CONFIG_KEY, { ...cfg, trustedKeys: [...cfg.trustedKeys, key] });
}

export async function loadRegistries(ctx: Ctx): Promise<RegistryRef[]> {
  const raw = await getSetting<unknown>(ctx.db, REGISTRIES_KEY, null);
  if (!Array.isArray(raw)) return DEFAULT_REGISTRIES;
  return raw.map((r) => registrySchema.safeParse(r)).flatMap((r) => (r.success ? [r.data] : []));
}

export async function saveRegistries(ctx: Ctx, list: RegistryRef[]): Promise<void> {
  await setSetting(ctx.db, REGISTRIES_KEY, list);
}

// ------------------------------------------------------------------ secrets

/** Secret plugin settings (writeOnly / password properties) and named secrets, sealed together. */
export interface SecretBag {
  settings: Record<string, string>;
  secrets: Record<string, string>;
}

export const emptyBag = (): SecretBag => ({ settings: {}, secrets: {} });

export function openSecrets(ctx: Ctx, stored: string | null | undefined): SecretBag {
  if (!stored) return emptyBag();
  try {
    const text = unseal(ctx.secret, SEAL_PURPOSE, stored);
    const raw = text ? (JSON.parse(text) as Partial<SecretBag>) : {};
    const strings = (o: unknown) => Object.fromEntries(Object.entries(o && typeof o === 'object' ? o : {}).filter((e): e is [string, string] => typeof e[1] === 'string'));
    return { settings: strings(raw.settings), secrets: strings(raw.secrets) };
  } catch {
    return emptyBag();
  }
}

export function sealSecrets(ctx: Ctx, bag: SecretBag): string | null {
  if (!Object.keys(bag.settings).length && !Object.keys(bag.secrets).length) return null;
  return seal(ctx.secret, SEAL_PURPOSE, JSON.stringify(bag));
}
