import fs from "node:fs/promises";
import path from "node:path";
import { getAudioCacheDir } from "./paths";

const MAX_CACHE_BYTES = 1024 * 1024 * 1024;
const CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const CHUNK_SIZE = 64 * 1024;
const activePaths = new Set<string>();

type AudioCache = {
  createReader: () => ReadableStream<Uint8Array>;
  isUsable: () => boolean;
  dispose: () => Promise<void>;
};

// The producer writes ahead to disk independently of FFmpeg. Each playback
// gets a new reader from byte zero, and waits for more data at the growing end.
const createAudioCache = async (
  source: ReadableStream<Uint8Array>,
  exited: Promise<number>,
  stopSource: () => void,
  error: (...messages: unknown[]) => void,
): Promise<AudioCache> => {
  const dir = getAudioCacheDir();
  await fs.mkdir(dir, { recursive: true });
  const cachePath = path.join(dir, `${crypto.randomUUID()}.audio`);
  const file = await fs.open(cachePath, "wx+", 0o600);
  activePaths.add(cachePath);
  let sourceReader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    sourceReader = source.getReader();
  } catch (err) {
    activePaths.delete(cachePath);
    await file.close();
    await fs.rm(cachePath, { force: true });
    throw err;
  }
  const waiters = new Set<() => void>();
  let written = 0;
  let complete = false;
  let disposed = false;
  let failure: Error | null = null;
  let cancelPump!: () => void;
  const cancelled = new Promise<void>((resolve) => { cancelPump = resolve; });
  let disposal: Promise<void> | null = null;

  const notify = () => {
    for (const wake of waiters) wake();
    waiters.clear();
  };

  const pump = (async () => {
    try {
      while (!disposed) {
        const { done, value } = await sourceReader.read();
        if (done || disposed) break;
        if (written + value.byteLength > MAX_CACHE_BYTES) {
          throw new Error("Audio cache exceeded its 1 GiB limit.");
        }
        let offset = 0;
        while (offset < value.byteLength) {
          const result = await file.write(value, offset, value.byteLength - offset, written + offset);
          if (!result.bytesWritten) throw new Error("Could not write audio cache.");
          offset += result.bytesWritten;
        }
        written += value.byteLength;
        notify();
      }
      if (!disposed) {
        const code = await Promise.race([exited, cancelled]);
        if (disposed) return;
        if (code !== 0) throw new Error(`yt-dlp audio download failed (exit ${code}).`);
        complete = true;
      }
    } catch (err) {
      if (!disposed) {
        failure = err instanceof Error ? err : new Error(String(err));
        error("Audio cache failed:", failure);
        stopSource();
      }
    } finally {
      sourceReader.releaseLock();
      notify();
    }
  })();

  return {
    isUsable: () => !disposed && failure === null,
    createReader: () => {
      let position = 0;
      let cancelled = false;
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          while (!cancelled) {
            if (disposed) { controller.close(); return; }
            if (position < written) {
              const buffer = new Uint8Array(Math.min(CHUNK_SIZE, written - position));
              try {
                const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
                if (cancelled) return;
                if (!bytesRead) throw new Error("Unexpected end of audio cache.");
                position += bytesRead;
                controller.enqueue(buffer.subarray(0, bytesRead));
              } catch (err) {
                if (!cancelled) controller.error(err);
              }
              return;
            }
            if (failure) { controller.error(failure); return; }
            if (complete) { controller.close(); return; }
            await new Promise<void>((resolve) => waiters.add(resolve));
          }
        },
        cancel() {
          cancelled = true;
          notify();
        },
      });
    },
    dispose: () => {
      if (disposal) return disposal;
      disposed = true;
      cancelPump();
      notify();
      stopSource();
      try { void sourceReader.cancel().catch(() => {}); } catch {}
      disposal = pump.finally(async () => {
        try { await file.close(); } catch {}
        try { await fs.rm(cachePath, { force: true }); } catch (err) { error("Failed to remove audio cache:", err); }
        activePaths.delete(cachePath);
      }).catch((err: unknown) => error("Failed to clean up audio cache:", err));
      return disposal;
    },
  };
};

const purgeStaleAudioCaches = async (): Promise<void> => {
  const dir = getAudioCacheDir();
  let names: string[];
  try { names = await fs.readdir(dir); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  for (const name of names) {
    if (!/^[\da-f-]{36}\.audio$/i.test(name)) continue;
    const filePath = path.join(dir, name);
    if (activePaths.has(filePath)) continue;
    try {
      const stat = await fs.stat(filePath);
      if (!activePaths.has(filePath) && stat.isFile() && Date.now() - stat.mtimeMs > CACHE_MAX_AGE_MS) {
        await fs.rm(filePath, { force: true });
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
};

export { createAudioCache, purgeStaleAudioCaches };
export type { AudioCache };