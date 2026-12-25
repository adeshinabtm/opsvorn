/** One organization's workspace on an install that serves several (OPSVORN_HOSTED_ORIGIN). */
export interface Organization {
  slug: string;
  createdAt: string;
}

const reserved = new Set([
  'www', 'admin', 'administrator', 'accounts', 'app', 'api', 'auth', 'billing', 'assets', 'blog', 'cdn', 'cloud',
  'dashboard', 'demo', 'dev', 'docs', 'email', 'ftp', 'help', 'home', 'imap', 'ingest', 'internal', 'localhost',
  'login', 'mail', 'mx', 'opsvorn', 'portal', 'pricing', 'register', 'root', 'security', 'signup', 'smtp', 'sso',
  'staging', 'static', 'status', 'support', 'test', 'web', 'webmail', 'wildcard',
]);

export function slugError(slug: string): string | null {
  if (slug.length < 3 || slug.length > 48 || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(slug)) {
    return 'Use 3–48 lowercase letters, numbers or single hyphens. Start with a letter and end with a letter or number.';
  }
  return reserved.has(slug) ? 'That address is reserved. Choose another name.' : null;
}

export function workspaceOrigin(base: string, slug: string): string {
  const error = slugError(slug);
  if (error) throw new Error(error);
  const url = new URL(base);
  url.hostname = `${slug}.${url.hostname}`;
  return url.origin;
}
