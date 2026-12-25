// Registers every built-in rule: the language packs plus one pseudo-rule per secret detector.
import { CODE_LANGUAGES } from '../../../shared/codesec';
import { registerRules, rule, type RuleDef } from '../rules';
import { listDetectors } from '../secrets';
import { GO_RULES } from './go';
import { JAVA_RULES } from './java';
import { JS_RULES, JS_TAINT_RULE_IDS } from './javascript';
import { PYTHON_RULES } from './python';
import { RUBY_RULES } from './ruby';

export { JS_TAINT_RULE_IDS };

export function secretRuleId(detector: string): string {
  return `secret.${detector}`;
}

const VALIDATION_TEXT = {
  checksum: 'checksum verified',
  format: 'structure verified',
  pair: 'key id and secret found together',
  entropy: 'high-entropy value near a provider keyword',
  pattern: 'pattern match',
} as const;

export const SECRET_RULES: RuleDef[] = listDetectors().map((d) =>
  rule(secretRuleId(d.id), d.name, {
    languages: [...CODE_LANGUAGES, 'other'],
    kind: 'secret',
    severity: d.severity,
    cwe: ['CWE-798'],
    owasp: 'A07',
    message: `${d.name} committed to source code.`,
    fix: 'Revoke or rotate the credential at the provider first, then remove it from the code (and history) and load it from a secrets manager or environment variable.',
    help: `Opsvorn found a value matching the ${d.name.toLowerCase().startsWith(d.provider.toLowerCase()) ? d.name : `${d.provider} ${d.name}`} format (${VALIDATION_TEXT[d.validation]}). Anyone with read access to the repository or its history can use it. The raw value is never stored by Opsvorn: findings keep a masked preview and a keyed hash.`,
    precision: d.validation === 'checksum' || d.validation === 'format' || d.validation === 'pair' ? 'high' : d.validation === 'entropy' ? 'low' : 'medium',
    tags: ['secret', d.provider.toLowerCase()],
  }),
);

export const PACK_RULES: RuleDef[] = [...JS_RULES, ...PYTHON_RULES, ...GO_RULES, ...JAVA_RULES, ...RUBY_RULES];

registerRules([...PACK_RULES, ...SECRET_RULES]);
