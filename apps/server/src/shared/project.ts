/** Who makes Opsvorn, where it lives and where to get help. Shown in the app and on the website. */
const source = 'https://github.com/adeshinabtm/opsvorn';
const owner = 'https://www.cloudvorn.com';

export const project = {
  license: 'Apache License 2.0',
  site: 'https://opsvorn.com',
  source,
  licenseText: `${source}/blob/main/LICENSE`,
  contributing: `${source}/blob/main/CONTRIBUTING.md`,
  releases: `${source}/releases`,
  issues: `${source}/issues`,
  security: `${source}/security/policy`,
  owner: 'Cloudvorn',
  ownerSite: owner,
  contact: `${owner}/contact`,
  book: `${owner}/book`,
  services: `${owner}/services`,
} as const;

/** A file or folder in the source repository. */
export const sourceFile = (path: string) => `${source}/blob/main/${path}`;
