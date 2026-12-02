import { createReadStream } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, normalize, sep } from 'node:path';
import type { Readable } from 'node:stream';

/** Where media files live. `local` now; `s3` / Supabase Storage later. */
export interface StorageDriver {
  put(key: string, data: Buffer, mime: string): Promise<void>;
  get(key: string): Promise<{ stream: Readable; size: number } | null>;
  read(key: string): Promise<Buffer | null>;
}

export class LocalStorageDriver implements StorageDriver {
  constructor(private readonly root: string) {}

  private resolve(key: string): string {
    const full = normalize(join(this.root, key));
    if (!full.startsWith(normalize(this.root) + sep)) throw new Error('invalid storage key');
    return full;
  }

  async put(key: string, data: Buffer): Promise<void> {
    const path = this.resolve(key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, data);
  }

  async read(key: string) {
    try {
      return await readFile(this.resolve(key));
    } catch {
      return null;
    }
  }

  async get(key: string) {
    const path = this.resolve(key);
    try {
      const s = await stat(path);
      return { stream: createReadStream(path), size: s.size };
    } catch {
      return null;
    }
  }
}

const EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/amr': 'amr',
  'video/mp4': 'mp4',
  'video/3gpp': '3gp',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
};

export function extensionForMime(mime: string | null | undefined): string {
  const base = mime?.split(';')[0]?.trim().toLowerCase() ?? '';
  return EXT_BY_MIME[base] ?? 'bin';
}

/** Agent uploads: storage/outbound/{yyyy}/{mm}/{uuid}.{ext} */
export function uploadKey(mime: string | null, at = new Date()): string {
  const yyyy = String(at.getUTCFullYear());
  const mm = String(at.getUTCMonth() + 1).padStart(2, '0');
  return `outbound/${yyyy}/${mm}/${randomUUID()}.${extensionForMime(mime)}`;
}

/** Which WhatsApp media type a MIME type is sent as, plus Meta's size limits. */
export function whatsappMediaTypeFor(mime: string): { type: 'image' | 'audio' | 'video' | 'document' | 'sticker'; maxBytes: number } {
  const m = mime.split(';')[0]!.trim().toLowerCase();
  // Meta only takes JPEG/PNG as images; anything else (webp, heic...) goes as a document.
  if (m === 'image/jpeg' || m === 'image/png') return { type: 'image', maxBytes: 5 * 1024 * 1024 };
  if (m.startsWith('audio/')) return { type: 'audio', maxBytes: 16 * 1024 * 1024 };
  if (m === 'video/mp4' || m === 'video/3gpp') return { type: 'video', maxBytes: 16 * 1024 * 1024 };
  return { type: 'document', maxBytes: 100 * 1024 * 1024 };
}

/** storage/{yyyy}/{mm}/{wamid}.{ext} */
export function mediaKey(wamid: string, mime: string | null, at = new Date()): string {
  const yyyy = String(at.getUTCFullYear());
  const mm = String(at.getUTCMonth() + 1).padStart(2, '0');
  const safeId = wamid.replace(/[^A-Za-z0-9_.=-]/g, '_');
  return `${yyyy}/${mm}/${safeId}.${extensionForMime(mime)}`;
}
