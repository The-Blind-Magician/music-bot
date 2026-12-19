import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createAudioCache, purgeStaleAudioCaches, type AudioCache } from "../src/server/audio-cache";
import { getAudioCacheDir, setDataDir } from "../src/server/paths";

let dir: string;
let cache: AudioCache | undefined;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "music-cache-test-"));
  setDataDir(dir);
});

afterEach(async () => {
  await cache?.dispose();
  cache = undefined;
  await fs.rm(dir, { recursive: true, force: true });
});

describe("audio cache", () => {
  test("streams incrementally, keeps downloading without a reader, and replays from the beginning", async () => {
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(controller) { source = controller; } });
    let stopped = 0;
    cache = await createAudioCache(stream, Promise.resolve(0), () => { stopped++; }, () => {});
    const first = cache.createReader().getReader();
    source.enqueue(new TextEncoder().encode("first"));
    expect(new TextDecoder().decode((await first.read()).value)).toBe("first");
    await first.cancel();
    source.enqueue(new TextEncoder().encode("second"));
    source.close();
    const replay = await new Response(cache.createReader()).text();
    expect(replay).toBe("firstsecond");
    expect(stopped).toBe(0);
    expect(await fs.readdir(getAudioCacheDir())).toHaveLength(1);
    await cache.dispose();
    expect(stopped).toBe(1);
    expect(await fs.readdir(getAudioCacheDir())).toEqual([]);
  });

  test("propagates failed downloads instead of treating partial files as complete", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array([1, 2])); controller.close(); },
    });
    cache = await createAudioCache(stream, Promise.resolve(1), () => {}, () => {});
    const reader = cache.createReader().getReader();
    expect((await reader.read()).value).toEqual(new Uint8Array([1, 2]));
    await expect(reader.read()).rejects.toThrow("audio download failed");
  });

  test("supports overlapping readers at different positions", async () => {
    let source!: ReadableStreamDefaultController<Uint8Array>;
    cache = await createAudioCache(
      new ReadableStream<Uint8Array>({ start(controller) { source = controller; } }),
      Promise.resolve(0), () => {}, () => {},
    );
    const first = cache.createReader().getReader();
    source.enqueue(new TextEncoder().encode("one"));
    expect(new TextDecoder().decode((await first.read()).value)).toBe("one");
    const second = cache.createReader().getReader();
    expect(new TextDecoder().decode((await second.read()).value)).toBe("one");
    source.enqueue(new TextEncoder().encode("two"));
    source.close();
    expect(new TextDecoder().decode((await first.read()).value)).toBe("two");
    expect(new TextDecoder().decode((await second.read()).value)).toBe("two");
    expect((await first.read()).done).toBe(true);
    expect((await second.read()).done).toBe(true);
  });

  test("disposes an incomplete download and unblocks waiting readers", async () => {
    const stream = new ReadableStream<Uint8Array>();
    let stopped = 0;
    cache = await createAudioCache(stream, new Promise<number>(() => {}), () => { stopped++; }, () => {});
    const reader = cache.createReader().getReader();
    const pending = reader.read();
    await cache.dispose();
    expect((await pending).done).toBe(true);
    expect(stopped).toBe(1);
    expect(await fs.readdir(getAudioCacheDir())).toEqual([]);
  });

  test("removes old abandoned files without touching active or unrelated files", async () => {
    cache = await createAudioCache(new ReadableStream<Uint8Array>(), new Promise<number>(() => {}), () => {}, () => {});
    const [active] = await fs.readdir(getAudioCacheDir());
    if (!active) throw new Error("Missing cache file");
    const stale = `${crypto.randomUUID()}.audio`;
    await fs.writeFile(path.join(getAudioCacheDir(), stale), "old");
    await fs.writeFile(path.join(getAudioCacheDir(), "other.txt"), "keep");
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await fs.utimes(path.join(getAudioCacheDir(), stale), old, old);
    await fs.utimes(path.join(getAudioCacheDir(), active), old, old);
    await purgeStaleAudioCaches();
    expect((await fs.readdir(getAudioCacheDir())).sort()).toEqual([active, "other.txt"].sort());
  });

  test.skipIf(!Bun.which("ffmpeg"))("feeds real FFmpeg processes from the same cached audio", async () => {
    const producer = Bun.spawn({
      cmd: ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "libopus", "-f", "webm", "pipe:1"],
      stdout: "pipe", stderr: "pipe",
    });
    cache = await createAudioCache(producer.stdout, producer.exited, () => { try { producer.kill(); } catch {} }, () => {});
    for (let i = 0; i < 2; i++) {
      const consumer = Bun.spawn({
        cmd: ["ffmpeg", "-v", "error", ...(i === 1 ? ["-ss", "0.5"] : []), "-i", "pipe:0", "-f", "null", "-"],
        stdin: cache.createReader(), stdout: "ignore", stderr: "pipe",
      });
      const [code, stderr] = await Promise.all([consumer.exited, new Response(consumer.stderr).text()]);
      expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    }
  });
});