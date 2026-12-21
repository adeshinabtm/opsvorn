// Outbound calls of connector actions and connection tests, with errors mapped to ActionError.
import { httpRequest, HttpRequestError, parseBody, type HttpRequest, type HttpResponse } from '../httpclient';
import { ActionError, short } from './types';

export interface CallOptions {
  signal?: AbortSignal;
  timeoutMs: number;
}

export async function send(req: Omit<HttpRequest, 'signal' | 'timeoutMs'>, opts: CallOptions): Promise<HttpResponse> {
  try {
    return await httpRequest({ ...req, signal: opts.signal, timeoutMs: opts.timeoutMs });
  } catch (err) {
    if (err instanceof HttpRequestError) {
      if (err.code === 'aborted') throw new ActionError('Cancelled', false);
      throw new ActionError(err.message, err.code !== 'invalid');
    }
    throw err;
  }
}

/** The error message of a JSON or XML error response, if there is one. */
export function errorText(res: HttpResponse): string | undefined {
  const body = parseBody(res);
  if (body && typeof body === 'object') {
    const b = body as Record<string, unknown>;
    for (const k of ['message', 'Message', 'error', 'errorMessage', 'error_description']) {
      const v = b[k];
      if (typeof v === 'string' && v) return short(v, 300);
      if (v && typeof v === 'object' && typeof (v as { message?: unknown }).message === 'string') return short((v as { message: string }).message, 300);
    }
  }
  const xml = /<Message>([^<]+)<\/Message>/.exec(res.body);
  if (xml) return short(xml[1]!, 300);
  const text = res.body.trim();
  return text && text.length < 300 && !text.startsWith('<') ? text : undefined;
}

export function statusError(service: string, res: HttpResponse): ActionError {
  const msg = errorText(res);
  const retryable = res.status >= 500 || res.status === 429 || res.status === 408;
  return new ActionError(`${service} returned HTTP ${res.status}${msg ? `: ${msg}` : ''}`, retryable, { status: res.status, body: parseBody(res) });
}

export const trimSlash = (s: string) => s.replace(/\/+$/, '');
