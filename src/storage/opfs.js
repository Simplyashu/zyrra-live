/**
 * OPFS storage for Zyrra Ashram library (PDF, MD, DOCX binaries + metadata + AI config).
 */
import { decryptVaultBytes } from './vault.js';

const ROOT_DIR = 'zyrra-ashram';
const DOCS_DIR = 'docs';
const AUDIO_DIR = 'audio';
const FB_PREFIX = 'zyrra_ashram_fb_';

let appDirPromise = null;
let storageMode = 'checking';

async function getAppDir() {
  if (!('storage' in navigator) || typeof navigator.storage.getDirectory !== 'function') {
    storageMode = 'localStorage-fallback';
    return null;
  }
  if (!appDirPromise) {
    appDirPromise = (async () => {
      try {
        const root = await navigator.storage.getDirectory();
        const dir = await root.getDirectoryHandle(ROOT_DIR, { create: true });
        await dir.getDirectoryHandle(DOCS_DIR, { create: true });
        await dir.getDirectoryHandle(AUDIO_DIR, { create: true });
        storageMode = 'OPFS';
        return dir;
      } catch {
        storageMode = 'localStorage-fallback';
        return null;
      }
    })();
  }
  return appDirPromise;
}

export async function initAshramStorage() {
  await getAppDir();
  const lib = await readMeta('library.json', null);
  if (!lib) {
    await writeMeta('library.json', []);
  }
  return storageMode;
}

export function getAshramStorageMode() {
  return storageMode;
}

export async function readMeta(name, fallback) {
  const dir = await getAppDir();
  if (!dir) {
    try {
      const raw = localStorage.getItem(FB_PREFIX + name);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }
  try {
    const fh = await dir.getFileHandle(name);
    const file = await fh.getFile();
    return JSON.parse(await file.text());
  } catch {
    return fallback;
  }
}

export async function writeMeta(name, data) {
  const dir = await getAppDir();
  const payload = JSON.stringify(data, null, 2);
  if (!dir) {
    try {
      localStorage.setItem(FB_PREFIX + name, payload);
    } catch {
      throw new Error('Local storage quota exceeded');
    }
    return;
  }
  const fh = await dir.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  await w.write(payload);
  await w.close();
}

export async function writeDocBytes(docId, uint8Array) {
  const dir = await getAppDir();
  if (!dir) {
    // Fallback base64 for small files
    let bin = '';
    uint8Array.forEach((b) => { bin += String.fromCharCode(b); });
    try {
      localStorage.setItem(FB_PREFIX + 'doc_' + docId, btoa(bin));
    } catch {
      throw new Error('Local storage quota exceeded');
    }
    return;
  }
  const docsDir = await dir.getDirectoryHandle(DOCS_DIR, { create: true });
  const fh = await docsDir.getFileHandle(docId, { create: true });
  const w = await fh.createWritable();
  await w.write(uint8Array);
  await w.close();
}

export async function readDocBytes(docId, fallbackUrl = '', onProgress = null, vaultCode = '') {
  const dir = await getAppDir();
  if (!dir) {
    const b64 = localStorage.getItem(FB_PREFIX + 'doc_' + docId);
    if (b64) {
      try {
        const bin = atob(b64);
        const arr = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        return arr;
      } catch {
        // Corrupt localStorage entry; fall through to fallbackUrl
      }
    }
  } else {
    try {
      const docsDir = await dir.getDirectoryHandle(DOCS_DIR, { create: true });
      const fh = await docsDir.getFileHandle(docId);
      const file = await fh.getFile();
      return new Uint8Array(await file.arrayBuffer());
    } catch {
      // Not cached in OPFS yet; fall through to fallbackUrl
    }
  }

  if (fallbackUrl) {
    let res;
    try {
      res = await fetch(fallbackUrl);
    } catch {
      throw new Error('Offline: open this book once while online to cache it in OPFS.');
    }
    if (!res.ok) throw new Error(`Failed to load document (${res.status})`);
    const total = Number(res.headers.get('content-length')) || 0;
    let bytes;
    if (res.body && typeof onProgress === 'function') {
      const reader = res.body.getReader();
      const chunks = [];
      let loaded = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        loaded += value.byteLength;
        onProgress({ loaded, total });
      }
      bytes = new Uint8Array(loaded);
      let offset = 0;
      for (const c of chunks) {
        bytes.set(c, offset);
        offset += c.byteLength;
      }
    } else {
      bytes = new Uint8Array(await res.arrayBuffer());
      onProgress?.({ loaded: bytes.byteLength, total: total || bytes.byteLength });
    }
    if (fallbackUrl.split('?')[0].endsWith('.zyrra')) {
      bytes = await decryptVaultBytes(bytes, vaultCode);
    }
    if (dir) {
      writeDocBytes(docId, bytes).catch(() => {});
    }
    return bytes;
  }
  return new Uint8Array();
}

export async function deleteDocBytes(docId) {
  const dir = await getAppDir();
  if (!dir) {
    localStorage.removeItem(FB_PREFIX + 'doc_' + docId);
    return;
  }
  try {
    const docsDir = await dir.getDirectoryHandle(DOCS_DIR);
    await docsDir.removeEntry(docId);
  } catch {
    // Ignore if already removed
  }
}

export async function writeAudioBytes(trackId, uint8Array) {
  const dir = await getAppDir();
  if (!dir) {
    throw new Error('Custom audio requires OPFS support.');
  }
  const audioDir = await dir.getDirectoryHandle(AUDIO_DIR, { create: true });
  const fh = await audioDir.getFileHandle(trackId, { create: true });
  const w = await fh.createWritable();
  await w.write(uint8Array);
  await w.close();
}

export async function readAudioBlob(trackId) {
  const dir = await getAppDir();
  if (!dir) return null;
  try {
    const audioDir = await dir.getDirectoryHandle(AUDIO_DIR, { create: true });
    const fh = await audioDir.getFileHandle(trackId);
    return await fh.getFile();
  } catch {
    return null;
  }
}

export async function deleteAudioBytes(trackId) {
  const dir = await getAppDir();
  if (!dir) return;
  try {
    const audioDir = await dir.getDirectoryHandle(AUDIO_DIR);
    await audioDir.removeEntry(trackId);
  } catch {
    // Ignore if already removed
  }
}

async function getMetaBytes(dir, name) {
  if (!dir) {
    return (localStorage.getItem(FB_PREFIX + name) || '').length;
  }
  try {
    const fh = await dir.getFileHandle(name);
    const file = await fh.getFile();
    return file.size;
  } catch {
    return 0;
  }
}

export async function getStorageBreakdown(library = []) {
  const dir = await getAppDir();
  const libMap = new Map(library.map((d) => [d.id, d]));
  const cachedBuiltins = { count: 0, bytes: 0, ids: [] };
  const uploads = { count: 0, bytes: 0 };

  if (!dir) {
    const prefix = FB_PREFIX + 'doc_';
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(prefix)) continue;
      const docId = key.slice(prefix.length);
      const b64 = localStorage.getItem(key) || '';
      const bytes = Math.floor(b64.length * 0.75);
      if (libMap.get(docId)?.builtin) {
        cachedBuiltins.count += 1;
        cachedBuiltins.bytes += bytes;
        cachedBuiltins.ids.push(docId);
      } else {
        uploads.count += 1;
        uploads.bytes += bytes;
      }
    }
  } else {
    try {
      const docsDir = await dir.getDirectoryHandle(DOCS_DIR, { create: true });
      for await (const [docId, handle] of docsDir.entries()) {
        if (handle.kind !== 'file') continue;
        const file = await handle.getFile();
        if (libMap.get(docId)?.builtin) {
          cachedBuiltins.count += 1;
          cachedBuiltins.bytes += file.size;
          cachedBuiltins.ids.push(docId);
        } else {
          uploads.count += 1;
          uploads.bytes += file.size;
        }
      }
    } catch {
      // Ignore directory iteration errors
    }
  }

  const [notesBytes, goalsBytes, chatsBytes, decksBytes, configBytes] = await Promise.all([
    getMetaBytes(dir, 'notes.json'),
    getMetaBytes(dir, 'goals.json'),
    getMetaBytes(dir, 'chats.json'),
    getMetaBytes(dir, 'study_decks.json'),
    getMetaBytes(dir, 'config.json'),
  ]);

  let quotaBytes = 0;
  try {
    const est = await navigator.storage?.estimate?.();
    if (est?.quota) quotaBytes = est.quota;
  } catch {
    // Ignore estimate errors
  }

  const totalBytes = cachedBuiltins.bytes + uploads.bytes + notesBytes + goalsBytes + chatsBytes + decksBytes + configBytes;
  return { totalBytes, quotaBytes, cachedBuiltins, uploads, notesBytes, goalsBytes, chatsBytes, decksBytes };
}

export async function clearCachedBuiltinDocs(ids = []) {
  for (const id of ids) {
    await deleteDocBytes(id);
  }
}
