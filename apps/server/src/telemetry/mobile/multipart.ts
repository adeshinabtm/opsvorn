// multipart/form-data parsing for symbol uploads (datadog-ci and the Opsvorn upload API).

export interface MultipartPart {
  name: string;
  filename: string | null;
  contentType: string | null;
  data: Buffer;
}

export class MultipartError extends Error {}

export function boundaryOf(contentType: string | undefined): string | null {
  const m = /boundary=(?:"([^"]+)"|([^;,\s]+))/i.exec(contentType ?? '');
  return m ? (m[1] ?? m[2] ?? null) : null;
}

export function parseMultipart(body: Buffer, boundary: string, maxParts = 32): MultipartPart[] {
  const delim = Buffer.from(`--${boundary}`);
  const parts: MultipartPart[] = [];
  let pos = body.indexOf(delim);
  if (pos < 0) throw new MultipartError('Multipart boundary not found');
  for (;;) {
    pos += delim.length;
    if (body[pos] === 0x2d && body[pos + 1] === 0x2d) break; // closing "--"
    // skip the line break after the boundary
    if (body[pos] === 0x0d) pos++;
    if (body[pos] === 0x0a) pos++;
    const headerEnd = body.indexOf('\r\n\r\n', pos);
    const lfHeaderEnd = body.indexOf('\n\n', pos);
    let dataStart: number;
    let headerText: string;
    if (headerEnd >= 0 && (lfHeaderEnd < 0 || headerEnd <= lfHeaderEnd)) {
      headerText = body.toString('utf8', pos, headerEnd);
      dataStart = headerEnd + 4;
    } else if (lfHeaderEnd >= 0) {
      headerText = body.toString('utf8', pos, lfHeaderEnd);
      dataStart = lfHeaderEnd + 2;
    } else throw new MultipartError('Malformed multipart part headers');
    const next = body.indexOf(delim, dataStart);
    if (next < 0) throw new MultipartError('Unterminated multipart body');
    let dataEnd = next;
    if (body[dataEnd - 1] === 0x0a) dataEnd--;
    if (body[dataEnd - 1] === 0x0d) dataEnd--;
    const headers: Record<string, string> = {};
    for (const line of headerText.split(/\r?\n/)) {
      const i = line.indexOf(':');
      if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
    }
    const disposition = headers['content-disposition'] ?? '';
    const name = /\bname="([^"]*)"/i.exec(disposition)?.[1] ?? /\bname=([^;\s]+)/i.exec(disposition)?.[1] ?? '';
    const filename = /\bfilename="([^"]*)"/i.exec(disposition)?.[1] ?? /\bfilename=([^;\s]+)/i.exec(disposition)?.[1] ?? null;
    parts.push({ name, filename, contentType: headers['content-type'] ?? null, data: body.subarray(dataStart, dataEnd) });
    if (parts.length > maxParts) throw new MultipartError('Too many multipart parts');
    pos = next;
  }
  return parts;
}

/** Builds a multipart body (tests, the demo and the dev script). */
export function buildMultipart(parts: Array<{ name: string; filename?: string; contentType?: string; data: Buffer | string }>, boundary = `----opsvorn${Date.now().toString(36)}`): { body: Buffer; contentType: string } {
  const chunks: Buffer[] = [];
  for (const p of parts) {
    let head = `--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"`;
    if (p.filename) head += `; filename="${p.filename}"`;
    head += '\r\n';
    if (p.contentType) head += `Content-Type: ${p.contentType}\r\n`;
    chunks.push(Buffer.from(`${head}\r\n`), typeof p.data === 'string' ? Buffer.from(p.data) : p.data, Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}
