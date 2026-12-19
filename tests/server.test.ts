import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setDataDir } from "../src/server/paths";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

type TDeferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

const deferred = <T,>(): TDeferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });

  return { promise, resolve, reject };
};

type TFakeProcess = {
  stdout: ReadableStream<Uint8Array> | null;
  stderr: ReadableStream<Uint8Array> | null;
  exited: Promise<number>;
  kill: ReturnType<typeof mock>;
};

const createFakeProcess = (
  options: { withStdout?: boolean } = {},
): TFakeProcess => ({
  stdout:
    options.withStdout === false ? null : new ReadableStream<Uint8Array>(),
  stderr: null,
  // never exits: a real track keeps the process alive until it ends
  exited: new Promise<number>(() => {}),
  kill: mock(() => {}),
});

type TMetadata = {
  title: string;
  thumbnailUrl?: string;
  durationSeconds?: number;
  webpageUrl?: string;
  isLive?: boolean;
};

let metadataImpl: (url: string) => Promise<TMetadata>;
let playlistImpl: (url: string) => Promise<TMetadata[]>;
let pipeImpl: (url: string) => Promise<TFakeProcess>;
let ytDlpCalls: string[] = [];
let spawnedCommands: unknown[] = [];

const originalSpawn = Bun.spawn;

const baseOptions = (sourceUrl: string) => ({
  sourceUrl,
  audioPayloadType: 111,
  audioSsrc: 1234,
  rtpHost: "127.0.0.1",
  audioRtpPort: 4000,
  log: () => {},
  error: () => {},
  debug: () => {},
});

// ---------------------------------------------------------------------------
// Module mocks: the host SDK and the binaries are unavailable under test
// ---------------------------------------------------------------------------

mock.module("@sharkord/plugin-sdk", () => ({
  Permission: {
    JOIN_VOICE_CHANNELS: "join-voice-channels",
    MANAGE_PLUGINS: "manage-plugins",
  },
  PluginSlot: { TOPBAR_RIGHT: "topbar-right" },
}));

mock.module("../src/server/yt-dlp", () => ({
  isYouTubePlaylist: (url: string) => {
    try {
      const parsed = new URL(url);
      const host = parsed.hostname.toLowerCase();
      return (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        (host === "youtu.be" || host === "youtube.com" || host.endsWith(".youtube.com")) &&
        (!!parsed.searchParams.get("list") || parsed.searchParams.has("start_radio"));
    }
    catch { return false; }
  },
  fetchPlaylistEntries: (url: string) => playlistImpl(url),
  isYouTubeUrl: (url: string) =>
    url.includes("youtube.com") ||
    url.includes("youtu.be") ||
    url.startsWith("ytsearch:"),
  fetchYouTubeMetadata: (url: string) => {
    ytDlpCalls.push(`metadata:${url}`);

    return metadataImpl(url);
  },
  spawnYouTubeAudioPipe: (url: string) => {
    ytDlpCalls.push(`audio:${url}`);

    return pipeImpl(url);
  },
  logYtDlpLine: () => {},
}));

mock.module("../src/server/downloads", () => ({
  pathExists: async () => false,
  areRequiredBinariesPresent: async () => true,
  downloadBinary: async () => {},
  ensureRequiredBinaries: async () => {},
  isBinaryDownloading: () => false,
}));

const { spawnMusicStream } = await import("../src/server/ffmpeg");
const { clearAllChannelStates, enqueueSource, getExistingState, getPlayerStateSnapshot, takeNextFromQueue } = await import("../src/server/player-state");
const server = await import("../src/server/index");

beforeEach(() => {
  ytDlpCalls = [];
  spawnedCommands = [];
  clearAllChannelStates();

  (Bun as unknown as { spawn: unknown }).spawn = (options: unknown) => {
    spawnedCommands.push(options);

    return createFakeProcess();
  };
});

afterEach(() => {
  (Bun as unknown as { spawn: unknown }).spawn = originalSpawn;
});

// ---------------------------------------------------------------------------
// spawnMusicStream
// ---------------------------------------------------------------------------

describe("spawnMusicStream", () => {
  test("starts the audio pipe without waiting for the metadata", async () => {
    const metadata = deferred<TMetadata>();
    const pipe = deferred<TFakeProcess>();

    metadataImpl = () => metadata.promise;
    pipeImpl = () => pipe.promise;

    const pending = spawnMusicStream(baseOptions("https://youtu.be/abc"));

    // both yt-dlp runs start together, so the slower one is not paid twice
    expect(ytDlpCalls).toEqual([
      "metadata:https://youtu.be/abc",
      "audio:https://youtu.be/abc",
    ]);

    metadata.resolve({ title: "Track", durationSeconds: 42 });
    pipe.resolve(createFakeProcess());

    const result = await pending;

    expect(result.title).toBe("Track");
    expect(result.durationSeconds).toBe(42);
  });

  test("feeds the audio pipe to ffmpeg", async () => {
    metadataImpl = async () => ({ title: "Track" });
    const pipe = createFakeProcess();

    pipeImpl = async () => pipe;

    await spawnMusicStream(baseOptions("https://youtu.be/abc"));

    const spawnOptions = spawnedCommands[0] as { cmd: string[]; stdin: unknown };

    expect(spawnOptions.cmd).toContain("pipe:0");
    expect(spawnOptions.stdin).toBe(pipe.stdout);
  });

  test("kills the audio pipe when the metadata fails", async () => {
    const metadata = deferred<TMetadata>();
    const pipe = createFakeProcess();

    metadataImpl = () => metadata.promise;
    pipeImpl = async () => pipe;

    const pending = spawnMusicStream(baseOptions("https://youtu.be/abc"));

    metadata.reject(new Error("metadata exploded"));

    await expect(pending).rejects.toThrow("metadata exploded");
    expect(pipe.kill).toHaveBeenCalledWith("SIGTERM");
  });

  test("rejects when the audio pipe has no stdout", async () => {
    const pipe = createFakeProcess({ withStdout: false });

    metadataImpl = async () => ({ title: "Track" });
    pipeImpl = async () => pipe;

    await expect(
      spawnMusicStream(baseOptions("https://youtu.be/abc")),
    ).rejects.toThrow("yt-dlp pipe is not available");
    expect(pipe.kill).toHaveBeenCalledWith("SIGTERM");
  });

  test("sends non-YouTube sources straight to ffmpeg", async () => {
    const result = await spawnMusicStream(
      baseOptions("https://example.com/track.mp3"),
    );

    expect(ytDlpCalls).toEqual([]);
    expect(result.title).toBe("https://example.com/track.mp3");
    expect((spawnedCommands[0] as { cmd: string[] }).cmd).toContain(
      "https://example.com/track.mp3",
    );
  });

  test("falls back to streaming if cache storage cannot be created", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "music-cache-unavailable-"));
    try {
      const file = path.join(dir, "not-a-directory");
      await fs.writeFile(file, "");
      setDataDir(file);
      metadataImpl = async () => ({ title: "Track", durationSeconds: 100 });
      const pipe = createFakeProcess();
      pipeImpl = async () => pipe;
      const error = mock(() => {});
      const result = await spawnMusicStream({ ...baseOptions("https://youtu.be/abc"), cacheAudio: true, error });
      expect(result.audioCache).toBeUndefined();
      expect((spawnedCommands[0] as { stdin: unknown }).stdin).toBe(pipe.stdout);
      expect(error).toHaveBeenCalled();
    } finally {
      setDataDir("/tmp/opencode/music-bot-test");
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// playMusic action
// ---------------------------------------------------------------------------

type TAction = {
  name: string;
  requires?: string;
  executes: (invoker: unknown, payload: unknown) => Promise<unknown>;
};

type TPush = {
  channelId: number;
  player: { streamActive: boolean; streamStarting: boolean; currentSong: string | null };
};

const createContext = () => {
  const actions = new Map<string, TAction>();
  const pushes: TPush[] = [];
  const producer = {
    observer: { on: mock(() => {}), off: mock(() => {}) },
    close: mock(() => {}),
  };

  const ctx = {
    dataPath: "/tmp/opencode/music-bot-test",
    logger: { log: () => {}, error: () => {}, debug: () => {} },
    push: { toAll: (payload: TPush) => pushes.push(payload) },
    voice: {
      getRouter: () => ({
        on: mock(() => {}),
        off: mock(() => {}),
        createPlainTransport: async () => ({
          produce: async () => producer,
          tuple: { localPort: 41234 },
          close: mock(() => {}),
        }),
      }),
      getListenInfo: () => ({ announcedAddress: "127.0.0.1", ip: "127.0.0.1" }),
      createStream: () => ({ remove: mock(() => {}) }),
    },
    settings: {
      register: async () => ({
        get: (key: string) => (key === "bitrate" ? "128k" : ""),
      }),
    },
    ui: { enable: () => {} },
    events: { on: () => {} },
    actions: { register: (action: TAction) => actions.set(action.name, action) },
    commands: { register: () => {} },
  };

  return { actions, ctx, pushes };
};

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("playMusic", () => {
  test("announces the starting state before the source resolves", async () => {
    const { actions, ctx, pushes } = createContext();

    await server.onLoad(ctx as never);

    const metadata = deferred<TMetadata>();
    const pipe = deferred<TFakeProcess>();

    metadataImpl = () => metadata.promise;
    pipeImpl = () => pipe.promise;

    const play = actions.get("playMusic");

    if (!play) throw new Error("playMusic was not registered");

    const pending = play.executes(
      { currentVoiceChannelId: 55, userId: 7 },
      { query: "https://youtu.be/abc" },
    );

    await settle();

    const startingPush = pushes.find(
      (push) =>
        push.channelId === 55 &&
        push.player.streamStarting &&
        !push.player.streamActive,
    );

    expect(startingPush).toBeDefined();

    metadata.resolve({ title: "Song", durationSeconds: 100 });
    pipe.resolve(createFakeProcess());

    await expect(pending).resolves.toMatchObject({
      message: "Now playing: Song",
    });

    const lastPush = pushes.at(-1);

    expect(lastPush?.player).toMatchObject({
      streamActive: true,
      streamStarting: false,
      currentSong: "Song",
    });
  });

  test("clears the starting state when the source fails", async () => {
    const { actions, ctx, pushes } = createContext();

    await server.onLoad(ctx as never);

    const metadata = deferred<TMetadata>();
    const pipe = createFakeProcess();

    metadataImpl = () => metadata.promise;
    pipeImpl = async () => pipe;

    const play = actions.get("playMusic");

    if (!play) throw new Error("playMusic was not registered");

    const pending = play.executes(
      { currentVoiceChannelId: 56, userId: 7 },
      { query: "https://youtu.be/abc" },
    );

    await settle();
    metadata.reject(new Error("extract failed"));

    await expect(pending).rejects.toThrow("extract failed");

    const lastPush = pushes.at(-1);

    expect(lastPush?.player).toMatchObject({
      streamActive: false,
      streamStarting: false,
    });
  });

  test("resolves queued search metadata and preserves the playable URL", async () => {
    const { actions, ctx } = createContext();
    await server.onLoad(ctx as never);
    metadataImpl = async (url) => url.startsWith("ytsearch:")
      ? { title: "Found track", webpageUrl: "https://youtube.com/watch?v=found", thumbnailUrl: "https://i.ytimg.com/found.jpg" }
      : { title: "First" };
    pipeImpl = async () => createFakeProcess();
    const play = actions.get("playMusic")!;
    const invoker = { currentVoiceChannelId: 60, userId: 7 };
    await play.executes(invoker, { query: "https://youtu.be/first" });
    const result = await play.executes(invoker, { query: "my search" });
    expect(result).toMatchObject({ player: { queue: [{
      position: 1, label: "Found track", url: "https://youtube.com/watch?v=found",
      thumbnailUrl: "https://i.ytimg.com/found.jpg", invokerUserId: 7,
    }] } });
  });

  test("plays the first mix entry and queues the rest when idle", async () => {
    const { actions, ctx } = createContext();
    await server.onLoad(ctx as never);
    playlistImpl = async () => Array.from({ length: 25 }, (_, i) => ({
      title: `Track ${i + 1}`, webpageUrl: `https://youtu.be/${i}`, thumbnailUrl: `https://example.com/${i}.jpg`,
    }));
    metadataImpl = async () => ({ title: "Track 1", webpageUrl: "https://youtu.be/0" });
    pipeImpl = async () => createFakeProcess();
    const result = await actions.get("playMusic")!.executes(
      { currentVoiceChannelId: 61, userId: 9 },
      { query: "https://www.youtube.com/watch?v=abc&list=RDabc" },
    ) as { player: { currentSongUrl: string; queue: unknown[] } };
    expect(result.player.currentSongUrl).toBe("https://youtu.be/0");
    expect(result.player.queue).toHaveLength(24);
    expect(result.player.queue[0]).toMatchObject({ label: "Track 2", url: "https://youtu.be/1", thumbnailUrl: "https://example.com/1.jpg" });
  });

  test("queues every mix entry behind the active track", async () => {
    const { actions, ctx } = createContext();
    await server.onLoad(ctx as never);
    metadataImpl = async () => ({ title: "First" });
    pipeImpl = async () => createFakeProcess();
    playlistImpl = async () => Array.from({ length: 25 }, (_, i) => ({
      title: `Mix ${i}`, webpageUrl: `https://youtu.be/${i}`,
    }));
    const play = actions.get("playMusic")!;
    const invoker = { currentVoiceChannelId: 63, userId: 8 };
    await play.executes(invoker, { query: "https://youtu.be/first" });
    const result = await play.executes(invoker, { query: "https://youtube.com/playlist?list=RDabc" }) as { player: { currentSong: string; queue: unknown[] } };
    expect(result.player.currentSong).toBe("First");
    expect(result.player.queue).toHaveLength(25);
    expect(result.player.queue[0]).toMatchObject({ label: "Mix 0", url: "https://youtu.be/0" });
  });

  test("starts the first ordinary playlist track and queues all remaining tracks in order", async () => {
    const { actions, ctx } = createContext();
    await server.onLoad(ctx as never);
    playlistImpl = async () => Array.from({ length: 30 }, (_, i) => ({
      title: `Track ${i}`, webpageUrl: `https://youtu.be/${i}`, thumbnailUrl: `https://example.com/${i}.jpg`,
    }));
    metadataImpl = async () => ({ title: "Track 0" });
    pipeImpl = async () => createFakeProcess();
    const result = await actions.get("playMusic")!.executes(
      { currentVoiceChannelId: 71, userId: 9 },
      { query: "https://youtube.com/watch?v=first&list=PLabc" },
    ) as { player: { currentSongUrl: string; queue: { label: string; url: string; thumbnailUrl: string; invokerUserId: number }[] } };
    expect(result.player.currentSongUrl).toBe("https://youtu.be/0");
    expect(result.player.queue).toHaveLength(29);
    expect(result.player.queue.map((item) => item.label)).toEqual(Array.from({ length: 29 }, (_, i) => `Track ${i + 1}`));
    expect(result.player.queue[28]).toMatchObject({ url: "https://youtu.be/29", thumbnailUrl: "https://example.com/29.jpg", invokerUserId: 9 });
  });

  test("queues every ordinary playlist track when already playing", async () => {
    const { actions, ctx } = createContext();
    await server.onLoad(ctx as never);
    metadataImpl = async () => ({ title: "First" });
    pipeImpl = async () => createFakeProcess();
    playlistImpl = async () => Array.from({ length: 30 }, (_, i) => ({
      title: `Track ${i}`, webpageUrl: `https://youtu.be/${i}`, thumbnailUrl: `https://example.com/${i}.jpg`,
    }));
    const play = actions.get("playMusic")!;
    const invoker = { currentVoiceChannelId: 72, userId: 10 };
    await play.executes(invoker, { query: "https://youtu.be/first" });
    const result = await play.executes(invoker, { query: "https://youtube.com/playlist?list=PLabc" }) as { player: { currentSong: string; queue: unknown[] } };
    expect(result.player.currentSong).toBe("First");
    expect(result.player.queue).toHaveLength(30);
    expect(result.player.queue[29]).toMatchObject({ label: "Track 29", url: "https://youtu.be/29", thumbnailUrl: "https://example.com/29.jpg", invokerUserId: 10 });
  });

  test("treats a radio link without list as a playlist", async () => {
    const { actions, ctx } = createContext();
    await server.onLoad(ctx as never);
    const radioUrl = "https://music.youtube.com/watch?v=abc&start_radio=1";
    const calls: string[] = [];
    playlistImpl = async (url) => {
      calls.push(url);
      return Array.from({ length: 25 }, (_, i) => ({ title: `Radio ${i}`, webpageUrl: `https://youtu.be/${i}` }));
    };
    metadataImpl = async () => ({ title: "Radio 0" });
    pipeImpl = async () => createFakeProcess();
    const result = await actions.get("playMusic")!.executes(
      { currentVoiceChannelId: 73, userId: 11 }, { query: radioUrl },
    ) as { player: { currentSongUrl: string; queue: unknown[] } };
    expect(calls).toEqual([radioUrl]);
    expect(result.player.currentSongUrl).toBe("https://youtu.be/0");
    expect(result.player.queue).toHaveLength(24);
  });

  test("keeps single video URLs and searches as individual tracks", async () => {
    const { actions, ctx } = createContext();
    await server.onLoad(ctx as never);
    playlistImpl = async () => { throw new Error("Unexpected playlist extraction"); };
    metadataImpl = async (url) => ({ title: url, webpageUrl: url.startsWith("ytsearch:") ? "https://youtu.be/found" : url });
    pipeImpl = async () => createFakeProcess();
    const play = actions.get("playMusic")!;
    const invoker = { currentVoiceChannelId: 74, userId: 12 };
    await play.executes(invoker, { query: "https://youtube.com/watch?v=first" });
    await play.executes(invoker, { query: "https://youtube.com/watch?v=second" });
    const result = await play.executes(invoker, { query: "some search" }) as { player: { queue: { url: string }[] } };
    expect(result.player.queue.map((item) => item.url)).toEqual(["https://youtube.com/watch?v=second", "https://youtu.be/found"]);
  });

  test("preserves submission order while metadata is being fetched", async () => {
    const { actions, ctx } = createContext();
    await server.onLoad(ctx as never);
    const first = deferred<TMetadata>();
    metadataImpl = (url) => url === "ytsearch:first" ? first.promise : Promise.resolve({ title: url });
    pipeImpl = async () => createFakeProcess();
    const play = actions.get("playMusic")!;
    const invoker = { currentVoiceChannelId: 64, userId: 8 };
    await play.executes(invoker, { query: "https://youtu.be/playing" });
    const pendingFirst = play.executes(invoker, { query: "first" });
    const pendingSecond = play.executes(invoker, { query: "second" });
    await settle();
    first.resolve({ title: "First", webpageUrl: "https://youtu.be/first" });
    await pendingFirst;
    const result = await pendingSecond as { player: { queue: { label: string }[] } };
    expect(result.player.queue.map((item) => item.label)).toEqual(["First", "second"]);
  });

  test("does not enqueue a mix after playback is stopped during extraction", async () => {
    const { actions, ctx } = createContext();
    await server.onLoad(ctx as never);
    const playlist = deferred<TMetadata[]>();
    playlistImpl = () => playlist.promise;
    const invoker = { currentVoiceChannelId: 62, userId: 7 };
    const pending = actions.get("playMusic")!.executes(invoker, { query: "https://youtube.com/playlist?list=RDabc" });
    await settle();
    await actions.get("stopMusic")!.executes(invoker, undefined);
    playlist.resolve([{ title: "Track", webpageUrl: "https://youtu.be/abc" }]);
    await expect(pending).rejects.toThrow("cancelled");
    expect(await actions.get("getPlayerState")!.executes(invoker, undefined)).toMatchObject({ streamActive: false, queue: [] });
  });
});

describe("reorderQueueItem", () => {
  const addTracks = (channelId: number) => {
    for (const title of ["A", "B", "C"]) {
      enqueueSource(channelId, { title, sourceUrl: `https://example.com/${title}`, thumbnailUrl: null, invokerUserId: 7 });
    }
    return getPlayerStateSnapshot(channelId).queue;
  };

  test("moves tracks in either direction and broadcasts the new order", async () => {
    const { actions, ctx, pushes } = createContext();
    await server.onLoad(ctx as never);
    const [a, b, c] = addTracks(70);
    if (!a || !b || !c) throw new Error("Missing test tracks");
    const action = actions.get("reorderQueueItem")!;
    expect(action.requires).toBe("join-voice-channels");
    const invoker = { currentVoiceChannelId: 70, userId: 7 };
    const moved = await action.executes(invoker, { itemId: a.id, targetId: c.id }) as { player: { queue: { id: string; position: number }[] } };
    expect(moved.player.queue.map((item) => item.id)).toEqual([b.id, c.id, a.id]);
    expect(moved.player.queue.map((item) => item.position)).toEqual([1, 2, 3]);
    expect(pushes.at(-1)).toMatchObject({ channelId: 70, player: { queue: [{ id: b.id }, { id: c.id }, { id: a.id }] } });
    await action.executes(invoker, { itemId: a.id, targetId: b.id });
    expect(takeNextFromQueue(70)?.id).toBe(a.id);
  });

  test("rejects stale, foreign, or missing track IDs without changing the queue", async () => {
    const { actions, ctx } = createContext();
    await server.onLoad(ctx as never);
    const first = addTracks(71);
    const second = addTracks(72);
    const action = actions.get("reorderQueueItem")!;
    const invoker = { currentVoiceChannelId: 71, userId: 7 };
    const original = first.map((item) => item.id);
    await expect(action.executes(invoker, { itemId: first[0]!.id, targetId: second[0]!.id })).rejects.toThrow("Queue changed");
    await expect(action.executes(invoker, { itemId: "missing", targetId: first[1]!.id })).rejects.toThrow("Queue changed");
    await expect(action.executes({ currentVoiceChannelId: null }, { itemId: first[0]!.id, targetId: first[1]!.id })).rejects.toThrow("voice channel");
    expect(getPlayerStateSnapshot(71).queue.map((item) => item.id)).toEqual(original);
    expect(getPlayerStateSnapshot(72).queue.map((item) => item.id)).toEqual(second.map((item) => item.id));
  });
});

describe("clearQueue", () => {
  test("clears only the caller's queue while keeping playback active", async () => {
    const { actions, ctx, pushes } = createContext();
    await server.onLoad(ctx as never);
    metadataImpl = async () => ({ title: "Playing" });
    const pipe = createFakeProcess();
    pipeImpl = async () => pipe;
    const invoker = { currentVoiceChannelId: 80, userId: 7 };
    await actions.get("playMusic")!.executes(invoker, { query: "https://youtu.be/playing" });
    for (const channelId of [80, 80, 81]) {
      enqueueSource(channelId, { title: "Queued", sourceUrl: "https://example.com/song", thumbnailUrl: null, invokerUserId: 7 });
    }

    const action = actions.get("clearQueue")!;
    expect(action.requires).toBe("join-voice-channels");
    const result = await action.executes(invoker, undefined);
    expect(result).toMatchObject({ message: "Cleared the queue.", player: { queue: [], currentSong: "Playing", streamActive: true } });
    expect(pushes.at(-1)).toMatchObject({ channelId: 80, player: { queue: [], currentSong: "Playing", streamActive: true } });
    expect(getPlayerStateSnapshot(81).queue).toHaveLength(1);
    expect(pipe.kill).not.toHaveBeenCalled();
  });

  test("requires a voice channel and handles an already empty queue", async () => {
    const { actions, ctx } = createContext();
    await server.onLoad(ctx as never);
    const action = actions.get("clearQueue")!;
    await expect(action.executes({ currentVoiceChannelId: null }, undefined)).rejects.toThrow("voice channel");
    await expect(action.executes({ currentVoiceChannelId: 82, userId: 7 }, undefined)).resolves.toMatchObject({ player: { queue: [] } });
  });
});

describe("pause and resume", () => {
  test("resumes cached audio while its original download is still in progress", async () => {
    const { actions, ctx } = createContext();
    await server.onLoad(ctx as never);
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const pipe = createFakeProcess();
    pipe.stdout = new ReadableStream<Uint8Array>({ start(controller) { source = controller; } });
    pipe.exited = Promise.resolve(0);
    metadataImpl = async () => ({ title: "Original", webpageUrl: "https://youtu.be/track", durationSeconds: 100, thumbnailUrl: "https://example.com/image.jpg" });
    pipeImpl = async () => pipe;
    const invoker = { currentVoiceChannelId: 98, userId: 7 };
    await actions.get("playMusic")!.executes(invoker, { query: "https://youtu.be/track" });
    const firstInput = (spawnedCommands[0] as { stdin: ReadableStream<Uint8Array> }).stdin.getReader();
    source.enqueue(new TextEncoder().encode("first"));
    expect(new TextDecoder().decode((await firstInput.read()).value)).toBe("first");
    await actions.get("pauseMusic")!.executes(invoker, undefined);
    await firstInput.cancel();
    expect(pipe.kill).not.toHaveBeenCalled();
    source.enqueue(new TextEncoder().encode("second"));
    const resumed = await actions.get("resumeMusic")!.executes(invoker, undefined);
    expect(resumed).toMatchObject({ player: { currentSong: "Original", currentThumbnailUrl: "https://example.com/image.jpg", currentTrackDurationSeconds: 100 } });
    expect(ytDlpCalls).toEqual(["metadata:https://youtu.be/track", "audio:https://youtu.be/track"]);
    const resumedInput = (spawnedCommands[1] as { stdin: ReadableStream<Uint8Array> }).stdin;
    const replay = new Response(resumedInput).text();
    source.close();
    expect(await replay).toBe("firstsecond");
    await actions.get("pauseMusic")!.executes(invoker, undefined);
    await actions.get("resumeMusic")!.executes(invoker, undefined);
    const replayAgain = (spawnedCommands[2] as { stdin: ReadableStream<Uint8Array> }).stdin;
    expect(await new Response(replayAgain).text()).toBe("firstsecond");
    expect(ytDlpCalls).toEqual(["metadata:https://youtu.be/track", "audio:https://youtu.be/track"]);
    await actions.get("stopMusic")!.executes(invoker, undefined);
  });

  test("does not cache live streams or refetch their metadata", async () => {
    const { actions, ctx } = createContext();
    await server.onLoad(ctx as never);
    metadataImpl = async () => ({ title: "Live", durationSeconds: 100, isLive: true });
    pipeImpl = async () => createFakeProcess();
    const invoker = { currentVoiceChannelId: 99, userId: 7 };
    await actions.get("playMusic")!.executes(invoker, { query: "https://youtu.be/live" });
    await actions.get("pauseMusic")!.executes(invoker, undefined);
    await actions.get("resumeMusic")!.executes(invoker, undefined);
    expect(ytDlpCalls).toEqual([
      "metadata:https://youtu.be/live", "audio:https://youtu.be/live", "audio:https://youtu.be/live",
    ]);
  });

  test("retries audio without refreshing metadata when the paused download fails", async () => {
    const { actions, ctx } = createContext();
    await server.onLoad(ctx as never);
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const exit = deferred<number>();
    const pipe = createFakeProcess();
    pipe.stdout = new ReadableStream<Uint8Array>({ start(controller) { source = controller; } });
    pipe.exited = exit.promise;
    metadataImpl = async () => ({ title: "Original", durationSeconds: 100 });
    pipeImpl = async () => pipe;
    const invoker = { currentVoiceChannelId: 100, userId: 7 };
    await actions.get("playMusic")!.executes(invoker, { query: "https://youtu.be/track" });
    await actions.get("pauseMusic")!.executes(invoker, undefined);
    const cache = getExistingState(100)?.currentAudioCache;
    if (!cache) throw new Error("Missing audio cache");
    source.close();
    exit.resolve(1);
    await expect(cache.createReader().getReader().read()).rejects.toThrow("audio download failed");
    pipeImpl = async () => createFakeProcess();
    await actions.get("resumeMusic")!.executes(invoker, undefined);
    expect(ytDlpCalls).toEqual([
      "metadata:https://youtu.be/track", "audio:https://youtu.be/track", "audio:https://youtu.be/track",
    ]);
  });

  test("freezes progress, resumes at the saved position, and ignores the old process exit", async () => {
    let now = 100_000;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    try {
      const { actions, ctx, pushes } = createContext();
      await server.onLoad(ctx as never);
      const processes: TFakeProcess[] = [];
      const commands: string[][] = [];
      (Bun as unknown as { spawn: unknown }).spawn = (options: { cmd: string[] }) => {
        const exit = deferred<number>();
        const process = createFakeProcess();
        process.exited = exit.promise;
        process.kill.mockImplementation((signal: string) => {
          if (signal === "SIGTERM") exit.resolve(0);
        });
        processes.push(process);
        commands.push(options.cmd);
        return process;
      };
      metadataImpl = async () => ({ title: "Playing", webpageUrl: "https://youtu.be/playing", durationSeconds: 100 });
      pipeImpl = async () => createFakeProcess();
      const invoker = { currentVoiceChannelId: 90, userId: 7 };
      await actions.get("playMusic")!.executes(invoker, { query: "https://youtu.be/playing" });
      enqueueSource(90, { title: "Next", sourceUrl: "https://youtu.be/next", thumbnailUrl: null, invokerUserId: 7 });
      now += 12_500;
      const pause = actions.get("pauseMusic")!;
      expect(pause.requires).toBe("join-voice-channels");
      await expect(pause.executes(invoker, undefined)).resolves.toMatchObject({ player: {
        currentSong: "Playing", streamActive: true, pausedAtEpochMs: 112_500,
        playbackStartedAtEpochMs: 100_000, queue: [{ label: "Next" }],
      } });
      await settle();
      expect(processes[0]!.kill).toHaveBeenCalledWith("SIGTERM");
      expect(getPlayerStateSnapshot(90)).toMatchObject({ currentSong: "Playing", pausedAtEpochMs: 112_500, queue: [{ label: "Next" }] });

      now += 60_000;
      const resume = actions.get("resumeMusic")!;
      expect(resume.requires).toBe("join-voice-channels");
      await expect(resume.executes(invoker, undefined)).resolves.toMatchObject({ player: {
        currentSong: "Playing", streamActive: true, pausedAtEpochMs: null,
        playbackStartedAtEpochMs: 160_000, queue: [{ label: "Next" }],
      } });
      const args = commands[1]!;
      expect(args.slice(args.indexOf("-ss"), args.indexOf("-ss") + 2)).toEqual(["-ss", "12.5"]);
      expect(args.indexOf("-ss")).toBeLessThan(args.indexOf("-i"));
      expect(pushes.at(-1)).toMatchObject({ channelId: 90, player: { pausedAtEpochMs: null, currentSong: "Playing" } });
    } finally {
      clock.mockRestore();
    }
  });

  test("skips a paused track without waiting for its old process", async () => {
    const { actions, ctx } = createContext();
    await server.onLoad(ctx as never);
    metadataImpl = async (url) => ({ title: url.endsWith("next") ? "Next" : "Playing" });
    pipeImpl = async () => createFakeProcess();
    const invoker = { currentVoiceChannelId: 91, userId: 7 };
    await actions.get("playMusic")!.executes(invoker, { query: "https://youtu.be/playing" });
    enqueueSource(91, { title: "Next", sourceUrl: "https://youtu.be/next", thumbnailUrl: null, invokerUserId: 7 });
    await actions.get("pauseMusic")!.executes(invoker, undefined);
    await actions.get("nextMusic")!.executes(invoker, undefined);
    await settle();
    expect(getPlayerStateSnapshot(91)).toMatchObject({ currentSong: "Next", streamActive: true, pausedAtEpochMs: null, queue: [] });
  });

  test("ignores a delayed exit from a skipped track after the next starts", async () => {
    const { actions, ctx } = createContext();
    await server.onLoad(ctx as never);
    const oldExit = deferred<number>();
    let spawned = 0;
    (Bun as unknown as { spawn: unknown }).spawn = () => {
      const process = createFakeProcess();
      if (spawned++ === 0) process.exited = oldExit.promise;
      return process;
    };
    metadataImpl = async (url) => ({ title: url.endsWith("next") ? "Next" : "Playing" });
    pipeImpl = async () => createFakeProcess();
    const invoker = { currentVoiceChannelId: 96, userId: 7 };
    await actions.get("playMusic")!.executes(invoker, { query: "https://youtu.be/playing" });
    enqueueSource(96, { title: "Next", sourceUrl: "https://youtu.be/next", thumbnailUrl: null, invokerUserId: 7 });
    enqueueSource(96, { title: "Later", sourceUrl: "https://youtu.be/later", thumbnailUrl: null, invokerUserId: 7 });
    await actions.get("nextMusic")!.executes(invoker, undefined);
    await settle();
    oldExit.resolve(0);
    await settle();
    expect(getPlayerStateSnapshot(96)).toMatchObject({ currentSong: "Next", streamActive: true, queue: [{ label: "Later" }] });
  });

  test("jumps from a paused track while retaining other queued tracks", async () => {
    const { actions, ctx } = createContext();
    await server.onLoad(ctx as never);
    metadataImpl = async (url) => ({ title: url.endsWith("chosen") ? "Chosen" : "Playing" });
    pipeImpl = async () => createFakeProcess();
    const invoker = { currentVoiceChannelId: 97, userId: 7 };
    await actions.get("playMusic")!.executes(invoker, { query: "https://youtu.be/playing" });
    enqueueSource(97, { title: "First", sourceUrl: "https://youtu.be/first", thumbnailUrl: null, invokerUserId: 7 });
    enqueueSource(97, { title: "Chosen", sourceUrl: "https://youtu.be/chosen", thumbnailUrl: null, invokerUserId: 7 });
    await actions.get("pauseMusic")!.executes(invoker, undefined);
    await actions.get("jumpToQueueItem")!.executes(invoker, { position: 2 });
    await settle();
    expect(getPlayerStateSnapshot(97)).toMatchObject({ currentSong: "Chosen", pausedAtEpochMs: null, queue: [{ label: "First" }] });
  });

  test("keeps a track paused when a resume attempt fails", async () => {
    const { actions, ctx } = createContext();
    await server.onLoad(ctx as never);
    metadataImpl = async () => ({ title: "Playing" });
    pipeImpl = async () => createFakeProcess();
    const invoker = { currentVoiceChannelId: 92, userId: 7 };
    await actions.get("playMusic")!.executes(invoker, { query: "https://youtu.be/playing" });
    await actions.get("pauseMusic")!.executes(invoker, undefined);
    const before = getPlayerStateSnapshot(92);
    pipeImpl = async () => { throw new Error("stream unavailable"); };
    await expect(actions.get("resumeMusic")!.executes(invoker, undefined)).rejects.toThrow("stream unavailable");
    expect(getPlayerStateSnapshot(92)).toMatchObject({
      currentSong: "Playing", streamActive: true, streamStarting: false,
      pausedAtEpochMs: before.pausedAtEpochMs, playbackStartedAtEpochMs: before.playbackStartedAtEpochMs,
    });
  });

  test("does not resurrect a track stopped while it is resuming", async () => {
    const { actions, ctx } = createContext();
    await server.onLoad(ctx as never);
    metadataImpl = async () => ({ title: "Playing" });
    pipeImpl = async () => createFakeProcess();
    const invoker = { currentVoiceChannelId: 94, userId: 7 };
    await actions.get("playMusic")!.executes(invoker, { query: "https://youtu.be/playing" });
    await actions.get("pauseMusic")!.executes(invoker, undefined);
    const pipe = deferred<TFakeProcess>();
    pipeImpl = () => pipe.promise;
    const pending = actions.get("resumeMusic")!.executes(invoker, undefined);
    await settle();
    await actions.get("stopMusic")!.executes(invoker, undefined);
    pipe.resolve(createFakeProcess());
    await expect(pending).rejects.toThrow("cancelled");
    expect(getPlayerStateSnapshot(94)).toMatchObject({ streamActive: false, streamStarting: false, currentSong: null, pausedAtEpochMs: null });
  });

  test("naturally advances the queue when the current process ends", async () => {
    const { actions, ctx } = createContext();
    await server.onLoad(ctx as never);
    const exit = deferred<number>();
    let spawned = 0;
    (Bun as unknown as { spawn: unknown }).spawn = () => {
      const process = createFakeProcess();
      if (spawned++ === 0) process.exited = exit.promise;
      return process;
    };
    metadataImpl = async (url) => ({ title: url.endsWith("next") ? "Next" : "Playing" });
    pipeImpl = async () => createFakeProcess();
    const invoker = { currentVoiceChannelId: 95, userId: 7 };
    await actions.get("playMusic")!.executes(invoker, { query: "https://youtu.be/playing" });
    enqueueSource(95, { title: "Next", sourceUrl: "https://youtu.be/next", thumbnailUrl: null, invokerUserId: 7 });
    exit.resolve(0);
    await settle();
    expect(getPlayerStateSnapshot(95)).toMatchObject({ currentSong: "Next", streamActive: true, queue: [] });
  });

  test("rejects pause and resume without an appropriate track", async () => {
    const { actions, ctx } = createContext();
    await server.onLoad(ctx as never);
    await expect(actions.get("pauseMusic")!.executes({ currentVoiceChannelId: null }, undefined)).rejects.toThrow("voice channel");
    await expect(actions.get("pauseMusic")!.executes({ currentVoiceChannelId: 93 }, undefined)).rejects.toThrow("no active track");
    await expect(actions.get("resumeMusic")!.executes({ currentVoiceChannelId: 93 }, undefined)).rejects.toThrow("no paused track");
  });
});
