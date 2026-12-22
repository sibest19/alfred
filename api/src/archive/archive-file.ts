import { constants } from 'node:fs';
import { open, readFile, readlink, realpath } from 'node:fs/promises';
import { isAbsolute, resolve, sep } from 'node:path';
import { MAX_ATTACHMENT_BYTES } from '../attachments.js';

function inDirectory(root: string, file: string) {
  return file.startsWith(root + sep);
}

function decodeMountPath(field: string) {
  return field.replace(/\\([0-7]{3})/g, (_match, code: string) => String.fromCharCode(parseInt(code, 8)));
}

export async function archiveFile(directory: string, path: string): Promise<{ bytes: Buffer } | { reason: string }> {
  if (!isAbsolute(directory) || directory === sep) return { reason: 'media_mount_unavailable' };
  if (isAbsolute(path) || path.split(sep).some((part) => !part || part === '..' || part === '.') || path.includes('\0')) {
    return { reason: 'invalid_media_path' };
  }
  try {
    const root = await realpath(directory);
    if (root === sep) return { reason: 'media_mount_unavailable' };
    const mounts = (await readFile('/proc/self/mountinfo', 'utf8').catch(() => '')).split('\n').map((line) => line.split(' '));
    const readOnlyMountIds = mounts.filter((fields) =>
      fields[4] && decodeMountPath(fields[4]) === root && fields[5]?.split(',').includes('ro')).map((fields) => fields[0]);
    if (!readOnlyMountIds.length) return { reason: 'media_mount_unavailable' };
    const canonical = await realpath(resolve(root, path));
    if (!inDirectory(root, canonical) || canonical !== resolve(root, path)) return { reason: 'invalid_media_path' };

    // The writer can rename a directory after realpath. Recheck the opened descriptor before reading any bytes.
    const file = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const [opened, fdinfo, metadata] = await Promise.all([
        readlink('/proc/self/fd/' + file.fd), readFile('/proc/self/fdinfo/' + file.fd, 'utf8'), file.stat(),
      ]);
      if (opened !== canonical || !metadata.isFile()) return { reason: 'invalid_media_path' };
      const mountId = /^mnt_id:\s+(\d+)/m.exec(fdinfo)?.[1];
      if (!mountId || !readOnlyMountIds.includes(mountId)) return { reason: 'media_mount_unavailable' };
      if (metadata.size > MAX_ATTACHMENT_BYTES) return { reason: 'attachment_size_limit' };
      const bytes = Buffer.allocUnsafe(metadata.size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset > MAX_ATTACHMENT_BYTES) return { reason: 'attachment_size_limit' };
      if (offset !== metadata.size) return { reason: 'media_changed' };
      return { bytes: bytes.subarray(0, offset) };
    } finally { await file.close(); }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { reason: code === 'ENOENT' ? 'media_missing' : code === 'ELOOP' ? 'invalid_media_path' : 'media_unavailable' };
  }
}
