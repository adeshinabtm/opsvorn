// multipart/form-data parsing for profile uploads (Datadog profiler, Pyroscope pprof ingest).
import { HttpError } from '../../lib/util';

export interface MultipartPart {
  /** Form field name (content-disposition name). */
  name: string;
  filename: string | null;
  contentType: string;
  data: Buffer;
}

const MAX_PARTS = 128;
const MAX_HEADER_BYTES = 16 * 1024;

/** The boundary parameter of a multipart Content-Type, or null. */
export function multipartBoundary(contentType: string | undefined): string | null {
  if (!contentType || !/^multipart\//i.test(contentType.trim())) return null;
  const m = /;\s*boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(contentType);
  const b = m?.[1] ?? m?.[2] ?? '';
  return b && b.length <= 200 ? b : null;
}

function headerParam(value: string, param: string): string | null {
  // name="x"; filename="y" (quoted strings may contain escaped quotes) or unquoted tokens
  const re = new RegExp(`(?:^|;)\\s*${param}\\s*=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|([^;]*))`, 'i');
  const m = re.exec(value);
  if (!m) return null;
  return m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : (m[2] ?? '').trim();
}

/** Parses a multipart/form-data body. Throws 400 for malformed bodies. */
export function parseMultipart(body: Buffer, boundary: string): MultipartPart[] {
  const delimiter = Buffer.from(`--${boundary}`);
  const parts: MultipartPart[] = [];
  let pos = body.indexOf(delimiter);
  if (pos < 0) throw new HttpError(400, 'Malformed multipart body: boundary not found');
  for (;;) {
    pos += delimiter.length;
    // closing delimiter "--boundary--"
    if (body[pos] === 0x2d && body[pos + 1] === 0x2d) break;
    // skip transport padding and the CRLF after the delimiter
    while (pos < body.length && (body[pos] === 0x20 || body[pos] === 0x09)) pos++;
    if (body[pos] === 0x0d && body[pos + 1] === 0x0a) pos += 2;
    else if (body[pos] === 0x0a) pos += 1;
    else throw new HttpError(400, 'Malformed multipart body: expected a line break after the boundary');
    let headerEnd = body.indexOf('\r\n\r\n', pos);
    let sepLen = 4;
    const lfEnd = body.indexOf('\n\n', pos);
    if (lfEnd >= 0 && (headerEnd < 0 || lfEnd < headerEnd)) {
      headerEnd = lfEnd;
      sepLen = 2;
    }
    if (headerEnd < 0 || headerEnd - pos > MAX_HEADER_BYTES) throw new HttpError(400, 'Malformed multipart body: part headers not terminated');
    const headers = new Map<string, string>();
    for (const line of body.toString('utf8', pos, headerEnd).split(/\r?\n/)) {
      const i = line.indexOf(':');
      if (i > 0) headers.set(line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim());
    }
    const dataStart = headerEnd + sepLen;
    const next = body.indexOf(Buffer.from(`\r\n--${boundary}`), dataStart);
    const nextLf = next < 0 ? body.indexOf(Buffer.from(`\n--${boundary}`), dataStart) : -1;
    if (next < 0 && nextLf < 0) throw new HttpError(400, 'Malformed multipart body: missing closing boundary');
    const dataEnd = next >= 0 ? next : nextLf;
    const disposition = headers.get('content-disposition') ?? '';
    const name = headerParam(disposition, 'name') ?? '';
    parts.push({
      name,
      filename: headerParam(disposition, 'filename'),
      contentType: (headers.get('content-type') ?? '').toLowerCase(),
      data: body.subarray(dataStart, dataEnd),
    });
    if (parts.length > MAX_PARTS) throw new HttpError(413, `Multipart body has more than ${MAX_PARTS} parts`);
    pos = dataEnd + (next >= 0 ? 2 : 1);
  }
  return parts;
}
