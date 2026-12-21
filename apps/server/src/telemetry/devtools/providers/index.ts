import type { DevtoolsProvider } from '../../../shared/devtools';
import { argocd } from './argocd';
import { bitbucket } from './bitbucket';
import { buildkite } from './buildkite';
import { circleci } from './circleci';
import type { ProviderAdapter } from './common';
import { configcat } from './configcat';
import { flagsmith } from './flagsmith';
import { flux } from './flux';
import { github } from './github';
import { gitlab } from './gitlab';
import { growthbook } from './growthbook';
import { jenkins } from './jenkins';
import { launchdarkly } from './launchdarkly';
import { split } from './split';
import { unleash } from './unleash';

export const ADAPTERS: Partial<Record<DevtoolsProvider, ProviderAdapter>> = {
  github,
  gitlab,
  bitbucket,
  circleci,
  buildkite,
  jenkins,
  argocd,
  flux,
  launchdarkly,
  unleash,
  flagsmith,
  growthbook,
  configcat,
  split,
};

export const adapterFor = (provider: string): ProviderAdapter | undefined => ADAPTERS[provider as DevtoolsProvider];
