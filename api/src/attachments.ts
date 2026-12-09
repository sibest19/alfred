import { spawn } from 'node:child_process';
import ICAL from 'ical.js';
import { HttpError } from './http.js';

export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const MAX_ICS_BYTES = 64 * 1024;
const MAX_EVENTS = 10;
const MAX_PAGES = 3;
const MAX_TEXT = 8000;
const MAX_IMAGE_BYTES = 128 * 1024;
const RASTER = new Set(['image/jpeg', 'image/png', 'image/webp']);

type Source =
  | { kind: 'mail'; id: string; part: string }
  | { kind: 'whatsapp'; id: string };

export const cleanAttachmentText = (value: string) =>
  value.replace(/[\p{Cf}\p{Cc}]/gu, (char) => char === '\n' || char === '\t' ? char : char === '\r' ? '\n' : '');

export function attachmentName(value?: string | null) {
  return value == null ? undefined : cleanAttachmentText(value).replace(/\s+/g, ' ').trim().slice(0, 200) || undefined;
}

function cleanType(value?: string | null) {
  const type = value?.split(';', 1)[0].trim().toLowerCase();
  return type && /^[a-z0-9!#$&^_.+-]{1,60}\/[a-z0-9!#$&^_.+-]{1,60}$/.test(type) ? type : undefined;
}

export function attachmentInfo(source: Source, name?: string | null, type?: string | null) {
  return { source, name: attachmentName(name), media_type: cleanType(type), untrusted: true as const };
}

type Info = ReturnType<typeof attachmentInfo>;
export const unavailable = (info: Info, reason: string) => ({ ...info, status: 'unavailable' as const, reason });

function format(info: Info) {
  const type = info.media_type;
  if (type === 'text/calendar' || type === 'application/ics' || type === 'application/icalendar') return 'text/calendar';
  if (type === 'application/pdf' || (type && RASTER.has(type))) return type;
  if (type && type !== 'application/octet-stream') return undefined;
  const extension = info.name?.split('.').pop()?.toLowerCase();
  const byExtension: Record<string, string> = {
    pdf: 'application/pdf', ics: 'text/calendar', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
  };
  return extension && Object.hasOwn(byExtension, extension) ? byExtension[extension] : undefined;
}

function invite(info: Info, bytes: Buffer) {
  if (bytes.length > MAX_ICS_BYTES) return unavailable(info, 'ics_size_limit');
  try {
    const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const calendar = new ICAL.Component(ICAL.parse(source));
    if (calendar.name !== 'vcalendar') return unavailable(info, 'invalid_ics');
    const events = calendar.getAllSubcomponents('vevent');
    if (!events.length) return unavailable(info, 'no_events');
    let partial = events.length > MAX_EVENTS;
    const field = (value: string, n: number) => {
      const safe = cleanAttachmentText(value).trim();
      partial ||= safe.length > n;
      return safe.slice(0, n);
    };
    const dates = (event: ICAL.Component, name: string) => {
      const property = event.getFirstProperty(name);
      const value = property?.getFirstValue();
      if (!(value instanceof ICAL.Time)) return undefined;
      const zone = property?.getParameter('tzid');
      return { value: value.toString(), all_day: value.isDate, timezone: typeof zone === 'string' ? field(zone, 120)
        : value.zone === ICAL.Timezone.utcTimezone ? 'UTC' : undefined };
    };
    const data = events.slice(0, MAX_EVENTS).map((event) => {
      const string = (name: string, n: number) => {
        const value = event.getFirstPropertyValue(name);
        return typeof value === 'string' ? field(value, n) : undefined;
      };
      return { title: string('summary', 300), location: string('location', 300), start: dates(event, 'dtstart'),
        end: dates(event, 'dtend'), duration: event.getFirstPropertyValue('duration')?.toString(),
        description: string('description', 600) };
    });
    return { ...info, status: partial ? 'partial' : 'readable', reason: partial ? 'ics_output_limit' : undefined, events: data };
  } catch {
    return unavailable(info, 'invalid_ics');
  }
}

class ExtractionError extends Error {}

// Each subprocess gets only local input, a bounded output, a shared deadline and no service credentials.
function run(tool: string, args: string[], input: Buffer, maxBytes: number, deadline: number): Promise<Buffer> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return Promise.reject(new ExtractionError('extraction_timeout'));
  return new Promise((resolve, reject) => {
    const child = spawn('prlimit', ['--as=536870912', '--', tool, ...args], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LC_ALL: 'C.UTF-8', OMP_THREAD_LIMIT: '1' },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let failure: string | undefined;
    const stop = (reason: string) => {
      failure ??= reason;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => stop('extraction_timeout'), remaining);
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) stop('extraction_output_limit');
      else chunks.push(chunk);
    });
    child.stdin.on('error', () => {}); // The extractor can reject before reading all input.
    child.on('error', () => { failure ??= 'extractor_unavailable'; });
    child.once('close', (code) => {
      clearTimeout(timer);
      const errors: Record<number, string> = { 42: 'image_pixel_limit', 43: 'animated_image_unsupported', 127: 'extractor_unavailable' };
      if (failure || code !== 0) reject(new ExtractionError(failure ?? errors[code ?? 0] ?? 'invalid_or_unreadable_file'));
      else resolve(Buffer.concat(chunks));
    });
    child.stdin.end(input);
  });
}

const OCR_OUTPUT = 128 * 1024;
const ocr = (bytes: Buffer, deadline: number) =>
  run('tesseract', ['stdin', 'stdout', '-l', 'eng+ita', '--psm', '11'], bytes, OCR_OUTPUT, deadline);
const extractionReason = (err: unknown) => err instanceof ExtractionError ? err.message : 'extraction_failed';

function extractedText(info: Info, value: string, reason?: string) {
  const text = cleanAttachmentText(value.replace(/\r\n/g, '\n')).trim();
  if (!text) return unavailable(info, reason ?? 'no_readable_text');
  if (text.length > MAX_TEXT) reason ??= 'text_output_limit';
  return { ...info, status: reason ? 'partial' : 'readable', reason, text: text.slice(0, MAX_TEXT) };
}

async function pdf(info: Info, bytes: Buffer, deadline: number) {
  if (bytes.subarray(0, 5).toString('ascii') !== '%PDF-') return unavailable(info, 'format_mismatch');
  const metadata = (await run('pdfinfo', ['-'], bytes, 32 * 1024, deadline)).toString();
  if (/^Encrypted:\s+yes/m.test(metadata)) return unavailable(info, 'encrypted_pdf');
  const pages = Number(/^Pages:\s+(\d+)/m.exec(metadata)?.[1]);
  if (!pages) return unavailable(info, 'invalid_or_unreadable_file');
  let reason = pages > MAX_PAGES ? 'pdf_page_limit' : undefined;
  const text: string[] = [];
  for (let page = 1; page <= Math.min(pages, MAX_PAGES); page++) {
    try {
      const range = ['-f', String(page), '-l', String(page)];
      const extracted = await run('pdftotext', [...range, '-enc', 'UTF-8', '-layout', '-', '-'], bytes, OCR_OUTPUT, deadline);
      let value = extracted.toString('utf8').trim();
      if (!value) {
        const raster = await run('pdftoppm', [...range, '-singlefile', '-scale-to', '2000', '-png', '-'], bytes, 4 * 1024 * 1024, deadline);
        value = (await ocr(raster, deadline)).toString('utf8').trim();
      }
      if (!value) reason ??= 'pdf_page_unreadable';
      else text.push(value);
    } catch (error) {
      reason = extractionReason(error);
      if (reason === 'extraction_timeout' || reason === 'extractor_unavailable') break;
    }
  }
  return extractedText(info, text.join('\n\n'), reason);
}

const normalizeImage = `
import io, sys
from PIL import Image, ImageOps

Image.MAX_IMAGE_PIXELS = None
expected = sys.argv[1]
im = Image.open(io.BytesIO(sys.stdin.buffer.read()), formats=[expected])
if im.width * im.height > 12000000:
    sys.exit(42)
if getattr(im, "is_animated", False):
    sys.exit(43)
im = ImageOps.exif_transpose(im)
im.thumbnail((2000, 2000))
rgba = im.convert("RGBA")
clean = Image.new("RGB", rgba.size, "white")
clean.paste(rgba, mask=rgba.getchannel("A"))
while True:
    for quality in (88, 70, 50):
        out = io.BytesIO()
        clean.save(out, format="JPEG", quality=quality, optimize=True)
        if out.tell() <= ${MAX_IMAGE_BYTES}:
            sys.stdout.buffer.write(out.getbuffer())
            sys.exit(0)
    clean.thumbnail((max(1, clean.width * 3 // 4), max(1, clean.height * 3 // 4)))
`;

let active = 0;
export async function extractAttachment(info: Info, bytes: Buffer, vision = false) {
  const type = format(info);
  if (!type) return unavailable(info, 'unsupported_format');
  if (!bytes.length) return unavailable(info, 'empty_attachment');
  if (bytes.length > MAX_ATTACHMENT_BYTES) return unavailable(info, 'attachment_size_limit');
  info = { ...info, media_type: type };
  if (type === 'text/calendar') return invite(info, bytes);
  if (active >= 2) throw new HttpError(429, 'attachment extraction is busy');
  active++;
  const deadline = Date.now() + 9000;
  try {
    if (type === 'application/pdf') return await pdf(info, bytes, deadline);
    const image = await run('python3', ['-I', '-c', normalizeImage, type.slice(6).toUpperCase()], bytes, MAX_IMAGE_BYTES, deadline);
    let result;
    try {
      result = extractedText(info, (await ocr(image, deadline)).toString('utf8'));
    } catch (error) {
      result = unavailable(info, extractionReason(error));
    }
    if (!vision) return result;
    return { ...result, status: result.status === 'unavailable' ? 'partial' : result.status,
      image: { mimeType: 'image/jpeg', data: image.toString('base64') } };
  } catch (error) {
    return unavailable(info, extractionReason(error));
  } finally { active--; }
}

export function attachmentVision(value?: string) {
  if (value !== undefined && value !== 'true' && value !== 'false') throw new HttpError(400, 'vision must be true or false');
  return value === 'true';
}
