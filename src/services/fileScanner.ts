import { LibraryFolder, MediaItem, MediaKind } from '../types/media';
import { detectMediaKind, getExtension } from '../utils/formatters';
import { getFileHandle, saveFileHandle } from './storage';
import {
  isTauriRuntime,
  TauriScannedDiskFile,
  tauriVerifyFilesExist,
  toTauriAssetUrl,
} from './tauriBridge';

const BROWSER_PROBE_EXTS = new Set([
  'mp4',
  'webm',
  'mov',
  'm4v',
  'mp3',
  'wav',
  'aac',
  'ogg',
  'm4a',
  'flac',
]);

export function canBrowserProbeMetadata(formatOrName: string): boolean {
  const clean = formatOrName.trim().toLowerCase();
  const ext = clean.includes('.') ? clean.split('.').pop() || '' : clean;
  return BROWSER_PROBE_EXTS.has(ext);
}

/**
 * Extracts real duration, resolution, and a lightweight video thumbnail
 * without copying the source file or overloading low-RAM hardware.
 */
export async function probeMediaMetadata(
  file: File | null,
  kind: MediaKind,
  url: string
): Promise<{ durationSec: number; resolution?: string; thumbnailUrl?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    let videoEl: HTMLVideoElement | null = null;
    let audioEl: HTMLAudioElement | null = null;

    const cleanup = () => {
      if (videoEl) {
        videoEl.onloadedmetadata = null;
        videoEl.onseeked = null;
        videoEl.onerror = null;
        videoEl.removeAttribute('src');
        videoEl.load();
        videoEl = null;
      }
      if (audioEl) {
        audioEl.onloadedmetadata = null;
        audioEl.onerror = null;
        audioEl.removeAttribute('src');
        audioEl.load();
        audioEl = null;
      }
    };

    const finish = (res: { durationSec: number; resolution?: string; thumbnailUrl?: string }) => {
      if (!settled) {
        settled = true;
        cleanup();
        resolve(res);
      }
    };

    const timeout = window.setTimeout(() => {
      finish({ durationSec: 0 });
    }, 1800);

    if (kind === 'video') {
      const video = document.createElement('video');
      videoEl = video;
      video.preload = 'metadata';
      video.muted = true;
      video.playsInline = true;

      video.onloadedmetadata = () => {
        const durationSec = Number.isFinite(video.duration) ? video.duration : 0;
        const resolution =
          video.videoWidth && video.videoHeight
            ? `${video.videoWidth}x${video.videoHeight}`
            : undefined;

        // Seek slightly into the video for a crisp representative thumbnail
        const targetSeek = durationSec > 2 ? Math.min(1.5, durationSec * 0.15) : 0;
        video.currentTime = targetSeek;
      };

      video.onseeked = () => {
        try {
          const canvas = document.createElement('canvas');
          const thumbW = 320;
          const aspect =
            video.videoWidth && video.videoHeight ? video.videoHeight / video.videoWidth : 9 / 16;
          canvas.width = thumbW;
          canvas.height = Math.round(thumbW * aspect);
          const ctx = canvas.getContext('2d');
          let thumbnailUrl: string | undefined;
          if (ctx && video.videoWidth > 0) {
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            thumbnailUrl = canvas.toDataURL('image/jpeg', 0.72);
          }
          clearTimeout(timeout);
          finish({
            durationSec: Number.isFinite(video.duration) ? video.duration : 0,
            resolution:
              video.videoWidth && video.videoHeight
                ? `${video.videoWidth}x${video.videoHeight}`
                : undefined,
            thumbnailUrl,
          });
        } catch {
          clearTimeout(timeout);
          finish({
            durationSec: Number.isFinite(video.duration) ? video.duration : 0,
          });
        }
      };

      video.onerror = () => {
        clearTimeout(timeout);
        finish({ durationSec: 0 });
      };

      video.src = url;
    } else {
      const audio = document.createElement('audio');
      audioEl = audio;
      audio.preload = 'metadata';
      audio.onloadedmetadata = () => {
        clearTimeout(timeout);
        finish({
          durationSec: Number.isFinite(audio.duration) ? audio.duration : 0,
        });
      };
      audio.onerror = () => {
        clearTimeout(timeout);
        finish({ durationSec: 0 });
      };
      audio.src = url;
    }

    // Prevent unused warning on file
    void file;
  });
}

export async function buildMediaItemFromFile(
  file: File,
  folderId: string,
  folderName: string,
  relativePath?: string,
  handleKey?: string
): Promise<MediaItem | null> {
  const kind = detectMediaKind(file.name);
  if (!kind) return null;

  const url = URL.createObjectURL(file);
  const meta = await probeMediaMetadata(file, kind, url);
  const rel = relativePath || file.webkitRelativePath || file.name;
  const id = handleKey
    ? `local_${handleKey}`
    : `file_${folderId}_${rel}_${file.size}_${file.lastModified}`.replace(/[^a-zA-Z0-9_-]/g, '_');

  return {
    id,
    name: file.name.replace(/\.[^.]+$/, ''),
    kind,
    format: getExtension(file.name).toUpperCase(),
    sizeBytes: file.size,
    durationSec: meta.durationSec,
    resolution: meta.resolution,
    folderId,
    folderName,
    relativePath: rel,
    absolutePath: `${folderName}/${rel}`,
    sourceType: handleKey ? 'handle' : 'file',
    url,
    thumbnailUrl: meta.thumbnailUrl,
    missing: false,
    addedAt: Date.now(),
  };
}

export function makeTauriMediaId(absolutePath: string): string {
  const normalized = absolutePath.replace(/\\/g, '/').toLowerCase();
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `tauri_${(hash >>> 0).toString(36)}`;
}

export async function buildMediaItemFromTauriDiskFile(
  diskFile: TauriScannedDiskFile,
  folderId: string,
  folderName: string,
  existingItem?: MediaItem,
  deferProbe = false
): Promise<MediaItem> {
  const url = toTauriAssetUrl(diskFile.absolutePath);
  const meta =
    existingItem && existingItem.durationSec > 0
      ? {
          durationSec: existingItem.durationSec,
          resolution: existingItem.resolution,
          thumbnailUrl: existingItem.thumbnailUrl,
        }
      : deferProbe || !canBrowserProbeMetadata(diskFile.format)
        ? {
            durationSec: existingItem?.durationSec || 0,
            resolution: existingItem?.resolution,
            thumbnailUrl: existingItem?.thumbnailUrl,
          }
        : await probeMediaMetadata(null, diskFile.kind, url);

  return {
    id: makeTauriMediaId(diskFile.absolutePath),
    name: diskFile.name,
    kind: diskFile.kind,
    format: diskFile.format,
    sizeBytes: diskFile.sizeBytes,
    durationSec: meta.durationSec,
    resolution: meta.resolution,
    folderId,
    folderName,
    relativePath: diskFile.relativePath,
    absolutePath: diskFile.absolutePath,
    sourceType: 'tauri-path',
    url,
    thumbnailUrl: meta.thumbnailUrl,
    subtitleCues: existingItem?.subtitleCues,
    subtitleName: existingItem?.subtitleName,
    missing: false,
    addedAt: existingItem?.addedAt || Date.now(),
  };
}

export async function probeMediaItemsInBackground(
  items: MediaItem[],
  onBatch: (
    updates: Map<string, { durationSec: number; resolution?: string; thumbnailUrl?: string }>
  ) => void,
  concurrency = 2
): Promise<void> {
  const candidates = items.filter(
    (it) =>
      !it.missing &&
      it.url &&
      it.durationSec <= 0 &&
      canBrowserProbeMetadata(it.format)
  );
  if (candidates.length === 0) return;

  let cursor = 0;
  const pendingUpdates = new Map<
    string,
    { durationSec: number; resolution?: string; thumbnailUrl?: string }
  >();

  const flush = () => {
    if (pendingUpdates.size === 0) return;
    const copy = new Map(pendingUpdates);
    pendingUpdates.clear();
    onBatch(copy);
  };

  const worker = async () => {
    while (cursor < candidates.length) {
      const idx = cursor++;
      const item = candidates[idx];
      if (!item?.url) continue;
      const meta = await probeMediaMetadata(null, item.kind, item.url);
      if (meta.durationSec > 0 || meta.thumbnailUrl) {
        pendingUpdates.set(item.id, meta);
        if (pendingUpdates.size >= 4) flush();
      }
      await new Promise((r) => window.setTimeout(r, 25));
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, candidates.length) }, () => worker())
  );
  flush();
}

/**
 * Recursively scans a FileSystemDirectoryHandle without copying files.
 */
export async function scanDirectoryHandle(
  dirHandle: FileSystemDirectoryHandle,
  folder: LibraryFolder,
  onProgress?: (scannedCount: number, currentFile: string) => void
): Promise<MediaItem[]> {
  const results: MediaItem[] = [];
  let count = 0;

  async function walk(currentDir: FileSystemDirectoryHandle, prefix: string) {
    for await (const [name, entry] of currentDir.entries()) {
      if (entry.kind === 'file') {
        const kind = detectMediaKind(name);
        if (!kind) continue;

        const fileHandle = entry as FileSystemFileHandle;
        const file = await fileHandle.getFile();
        const rel = prefix ? `${prefix}/${name}` : name;
        const handleKey = `${folder.id}__${rel}`;
        await saveFileHandle(handleKey, fileHandle);

        const item = await buildMediaItemFromFile(file, folder.id, folder.name, rel, handleKey);
        if (item) {
          results.push(item);
          count++;
          onProgress?.(count, rel);
        }
      } else if (entry.kind === 'directory' && folder.recursive) {
        const nextPrefix = prefix ? `${prefix}/${name}` : name;
        await walk(entry as FileSystemDirectoryHandle, nextPrefix);
      }
    }
  }

  await walk(dirHandle, '');
  return results;
}

/**
 * Re-validates stored FileSystemHandle items on startup or Refresh Library.
 * Marks files as missing if drive/USB is disconnected without deleting playlist references.
 */
export async function resolveSavedHandleItems(
  items: MediaItem[]
): Promise<{ updated: MediaItem[]; missingCount: number }> {
  let missingCount = 0;
  const updated: MediaItem[] = [];

  const tauriItems = items.filter((i) => i.sourceType === 'tauri-path');
  const tauriExistsMap = new Map<string, boolean>();
  if (tauriItems.length > 0 && isTauriRuntime()) {
    try {
      const checks = await tauriVerifyFilesExist(tauriItems.map((t) => t.absolutePath));
      tauriItems.forEach((t, idx) => {
        tauriExistsMap.set(t.id, Boolean(checks[idx]));
      });
    } catch {
      // ignore if IPC unavailable
    }
  }

  for (const item of items) {
    if (item.sourceType === 'builtin') {
      updated.push(item);
      continue;
    }

    if (item.sourceType === 'tauri-path') {
      const exists = tauriExistsMap.has(item.id) ? tauriExistsMap.get(item.id) : true;
      if (!exists) {
        missingCount++;
        updated.push({ ...item, missing: true });
      } else {
        updated.push({
          ...item,
          url: toTauriAssetUrl(item.absolutePath),
          missing: false,
        });
      }
      continue;
    }

    if (item.sourceType === 'handle') {
      const handleKey = item.id.replace(/^local_/, '');
      const handle = await getFileHandle<FileSystemFileHandle>(handleKey);
      if (!handle) {
        missingCount++;
        updated.push({ ...item, missing: true, url: undefined });
        continue;
      }

      try {
        // Check permission silently first
        const perm = await (handle as FileSystemFileHandle & {
          queryPermission?: (desc: { mode: string }) => Promise<string>;
        }).queryPermission?.({ mode: 'read' });
        if (perm === 'denied') {
          missingCount++;
          updated.push({ ...item, missing: true, url: undefined });
          continue;
        }
        const file = await handle.getFile();
        const url = URL.createObjectURL(file);
        updated.push({ ...item, url, missing: false });
      } catch {
        missingCount++;
        updated.push({ ...item, missing: true, url: undefined });
      }
    } else {
      // Transient session File objects cannot survive a full page reload unless re-located
      if (!item.url) {
        missingCount++;
        updated.push({ ...item, missing: true });
      } else {
        updated.push(item);
      }
    }
  }

  return { updated, missingCount };
}
