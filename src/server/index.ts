import {
  Permission,
  PluginSlot,
  type PluginContext,
  type UnloadPluginContext,
} from "@sharkord/plugin-sdk";
import type { PlayerActionResponse, TSharkord } from "../contract";
import { purgeStaleAudioCaches, type AudioCache } from "./audio-cache";
import {
  areRequiredBinariesPresent,
  downloadBinary,
  ensureRequiredBinaries,
  isBinaryDownloading,
  type TBinaryName,
} from "./downloads";
import { killMusicStream, spawnMusicStream } from "./ffmpeg";
import { setDataDir } from "./paths";
import {
  clearAllChannelStates,
  enqueueSource,
  formatSourceLabel,
  getChannelIds,
  getExistingState,
  getPlayerStateSnapshot,
  getState,
  removeQueueItem,
  reorderQueueItem,
  takeNextFromQueue,
} from "./player-state";
import { fetchPlaylistEntries, fetchYouTubeMetadata, isYouTubePlaylist, isYouTubeUrl, type TYtDlpMetadataResult } from "./yt-dlp";

type TMusicContext = PluginContext<TSharkord>;

type TCleanupContext = Pick<TMusicContext, "logger"> &
  Partial<Pick<TMusicContext, "push">>;

type PlaybackSettings = {
  bitrate: string;
  proxy?: string;
};

let binariesReady = false;
let binariesInitError: Error | null = null;
let lifecycleGeneration = 0;

const publishPlayerState = (ctx: TCleanupContext, channelId: number): void => {
  ctx.push?.toAll({ channelId, player: getPlayerStateSnapshot(channelId) });
};

const cleanupChannel = (ctx: TCleanupContext, channelId: number, preserveCache = false): void => {
  const state = getExistingState(channelId);

  if (!state) return;

  state.playbackGeneration++;
  killMusicStream(state.ffmpegProcess);
  if (!preserveCache) {
    state.currentAudioCache?.dispose();
    state.currentAudioCache = null;
  }

  state.ffmpegProcess = null;

  if (state.producerCloseHandler && state.audioProducer) {
    state.audioProducer.observer.off("close", state.producerCloseHandler);
  }

  if (state.routerCloseHandler && state.router) {
    state.router.off("@close", state.routerCloseHandler);
  }

  try {
    state.streamHandle?.remove();
  } catch {}

  try {
    state.audioProducer?.close();
  } catch {}

  try {
    state.audioTransport?.close();
  } catch {}

  state.streamHandle = null;
  state.audioProducer = null;
  state.audioTransport = null;
  state.router = null;
  state.routerCloseHandler = null;
  state.producerCloseHandler = null;
  state.streamActive = false;
  state.streamStarting = false;
  state.pausedAtEpochMs = null;
  state.currentSong = null;
  state.currentSongUrl = null;
  state.currentSourceUrl = null;
  state.currentInvokerUserId = null;
  state.currentThumbnailUrl = null;
  state.playbackStartedAtEpochMs = null;
  state.currentTrackDurationSeconds = null;

  publishPlayerState(ctx, channelId);
};

const startBinaryBootstrap = (ctx: TMusicContext): void => {
  binariesReady = false;
  binariesInitError = null;

  ensureRequiredBinaries(ctx.logger)
    .then(() => {
      binariesReady = true;
      ctx.logger.log("Required music binaries are ready");
    })
    .catch((err: unknown) => {
      binariesInitError = err instanceof Error ? err : new Error(String(err));
      ctx.logger.error("Failed to prepare required music binaries", err);
    });
};

const assertStreamingBinariesReady = async (): Promise<void> => {
  if (binariesInitError) {
    throw new Error(
      `Failed to prepare required binaries: ${binariesInitError.message}`,
    );
  }

  if (binariesReady || (await areRequiredBinariesPresent())) {
    binariesReady = true;
    return;
  }

  throw new Error(
    "Required music binaries are still downloading. Try again in a moment.",
  );
};

const requireVoiceChannelId = (
  channelId: number | null | undefined,
  errorMessage: string,
): number => {
  if (!channelId) {
    throw new Error(errorMessage);
  }

  return channelId;
};

const normalizePlayableSource = (query: string): string => {
  const trimmedQuery = query.trim();

  if (!trimmedQuery) {
    throw new Error("You must provide a search query or URL.");
  }

  if (!/^https?:\/\//.test(trimmedQuery)) {
    return `ytsearch:${trimmedQuery}`;
  }

  return trimmedQuery;
};

const buildActionResult = (
  ctx: TMusicContext,
  message: string,
  channelId: number,
): PlayerActionResponse => {
  publishPlayerState(ctx, channelId);

  return { message, player: getPlayerStateSnapshot(channelId) };
};

const makeStreamEndHandler = (
  ctx: TMusicContext,
  channelId: number,
  options: PlaybackSettings,
  generation: number,
): (() => void) => () => {
  const state = getExistingState(channelId);
  if (!state || state.playbackGeneration !== generation) return;

  ctx.logger.log("Music ended in channel", channelId);
  const shouldStartNext = state.endAction === "next" ||
    (state.endAction !== "stop" && state.queue.length > 0);
  state.endAction = "none";
  cleanupChannel(ctx, channelId);

  if (shouldStartNext) {
    playNextInQueue(ctx, channelId, options).catch((err: unknown) =>
      ctx.logger.error("Failed to start the next track", err),
    );
  }
};

const startMusicStream = async (
  ctx: TMusicContext,
  channelId: number,
  sourceUrl: string,
  options: PlaybackSettings,
  invokerUserId: number,
  startAtSeconds = 0,
  onFailure?: () => void,
  resume?: { audioCache: AudioCache | null; metadata: TYtDlpMetadataResult },
): Promise<string> => {
  const state = getState(channelId);

  if (state.streamActive) {
    throw new Error("Music is already playing in this channel.");
  }

  if (state.streamStarting) {
    throw new Error("Music is already starting. Please wait.");
  }

  state.streamStarting = true;
  const generation = ++state.playbackGeneration;
  // let everyone in the channel see the wait; resolving the source takes seconds
  publishPlayerState(ctx, channelId);

  try {
    const router = ctx.voice.getRouter(channelId);
    const { announcedAddress, ip } = ctx.voice.getListenInfo();

    state.router = router;

    const routerCloseHandler = () => {
      if (state.routerCloseHandler !== routerCloseHandler) return;
      ctx.logger.log("Router closed, cleaning up channel", channelId);
      cleanupChannel(ctx, channelId);
    };
    state.routerCloseHandler = routerCloseHandler;

    router.on("@close", state.routerCloseHandler);

    const audioSsrc = Math.floor(Math.random() * 1e9);

    const transport = await router.createPlainTransport({
      listenIp: {
        ip,
        announcedIp: announcedAddress,
      },
      rtcpMux: true,
      comedia: true,
      enableSrtp: false,
    });

    if (state.playbackGeneration !== generation) {
      transport.close();
      throw new Error("Playback request was cancelled.");
    }
    state.audioTransport = transport;

    const producer = await transport.produce({
      kind: "audio",
      rtpParameters: {
        codecs: [
          {
            mimeType: "audio/opus",
            payloadType: 111,
            clockRate: 48000,
            channels: 2,
            parameters: {},
            rtcpFeedback: [],
          },
        ],
        encodings: [{ ssrc: audioSsrc }],
      },
    });

    if (state.playbackGeneration !== generation) {
      producer.close();
      throw new Error("Playback request was cancelled.");
    }
    state.audioProducer = producer;

    ctx.logger.log("Final source URL:", sourceUrl);

    const result = await spawnMusicStream({
      sourceUrl,
      audioPayloadType: 111,
      audioSsrc,
      rtpHost: ip,
      audioRtpPort: state.audioTransport.tuple.localPort,
      volume: state.volume,
      startAtSeconds,
      cacheAudio: !resume,
      cachedAudio: resume?.audioCache ?? undefined,
      cachedMetadata: resume?.metadata,
      bitrate: options.bitrate,
      proxy: options.proxy,
      log: ctx.logger.log,
      error: ctx.logger.error,
      debug: ctx.logger.debug,
      onEnd: makeStreamEndHandler(ctx, channelId, options, generation),
    });

    if (state.playbackGeneration !== generation) {
      killMusicStream(result.process);
      result.audioCache?.dispose();
      throw new Error("Playback request was cancelled.");
    }
    state.ffmpegProcess = result.process;
    state.currentAudioCache = result.audioCache ?? null;

    state.streamHandle = ctx.voice.createStream({
      key: "music",
      channelId,
      title: result.title,
      avatarUrl: "https://i.imgur.com/uVBNUK9.png",
      bannerUrl: result.thumbnailUrl,
      producers: {
        audio: state.audioProducer,
      },
    });

    const producerCloseHandler = () => {
      if (state.producerCloseHandler === producerCloseHandler) cleanupChannel(ctx, channelId);
    };
    state.producerCloseHandler = producerCloseHandler;

    state.audioProducer.observer.on("close", state.producerCloseHandler);

    state.currentSong = result.title;
    state.currentSongUrl = result.webpageUrl ?? null;
    state.currentSourceUrl = result.webpageUrl ?? sourceUrl;
    state.currentInvokerUserId = invokerUserId;
    state.currentThumbnailUrl = result.thumbnailUrl ?? null;
    state.playbackStartedAtEpochMs = Date.now() - startAtSeconds * 1000;
    state.currentTrackDurationSeconds = result.durationSeconds ?? null;
    state.streamActive = true;
    state.endAction = "none";
    state.streamStarting = false;

    publishPlayerState(ctx, channelId);

    return `Now playing: ${result.title}`;
  } catch (err) {
    if (state.playbackGeneration === generation) {
      cleanupChannel(ctx, channelId, !!resume?.audioCache);
      onFailure?.();
    }
    throw err;
  }
};

const playNextInQueue = async (
  ctx: TMusicContext,
  channelId: number,
  options: PlaybackSettings,
): Promise<string> => {
  const nextItem = takeNextFromQueue(channelId);

  if (!nextItem) {
    publishPlayerState(ctx, channelId);

    return "Queue is empty.";
  }

  return startMusicStream(
    ctx,
    channelId,
    nextItem.sourceUrl,
    options,
    nextItem.invokerUserId,
  );
};

const onLoad = async (ctx: TMusicContext) => {
  const lifecycle = ++lifecycleGeneration;
  setDataDir(ctx.dataPath);
  void purgeStaleAudioCaches().catch((err: unknown) =>
    ctx.logger.error("Failed to clean up stale audio caches", err),
  );
  startBinaryBootstrap(ctx);

  ctx.logger.log("Music Bot loaded");

  // the panel is only useful to someone who can be in a voice channel; owners
  // narrow this further per role in the plugin's permissions
  ctx.ui.enable({ [PluginSlot.TOPBAR_RIGHT]: Permission.JOIN_VOICE_CHANNELS });

  const settings = await ctx.settings.register([
    {
      key: "bitrate",
      name: "Bitrate",
      description: "The bitrate for the music stream",
      type: "string",
      defaultValue: "128k",
    },
    {
      key: "proxy",
      name: "Proxy URL",
      description:
        "Optional proxy URL for YouTube requests (e.g. http://localhost:8080)",
      type: "string",
      defaultValue: "",
    },
  ] as const);

  const getPlaybackSettings = (): PlaybackSettings => ({
    bitrate: settings.get("bitrate"),
    proxy: settings.get("proxy"),
  });

  // Serialize submissions per channel so slow metadata lookups cannot reorder them.
  const pendingPlays = new Map<number, Promise<unknown>>();
  const playGenerations = new Map<number, number>();
  const cancelPendingPlays = (channelId: number) => {
    playGenerations.set(channelId, (playGenerations.get(channelId) ?? 0) + 1);
  };
  const serializePlay = <T>(channelId: number, run: () => Promise<T>): Promise<T> => {
    const previous = pendingPlays.get(channelId) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(run);
    pendingPlays.set(channelId, current);
    void current.finally(() => {
      if (pendingPlays.get(channelId) === current) pendingPlays.delete(channelId);
    }).catch(() => {});
    return current;
  };

  ctx.events.on("voice:runtime_closed", ({ channelId }) => {
    cancelPendingPlays(channelId);
    const state = getExistingState(channelId);

    if (state) {
      state.endAction = "stop";
    }

    cleanupChannel(ctx, channelId);
  });

  ctx.actions.register({
    name: "getPlayerState",
    description: "Reads what is playing in the caller's voice channel",
    executes: async (invoker) =>
      getPlayerStateSnapshot(invoker.currentVoiceChannelId),
  });

  ctx.actions.register({
    name: "playMusic",
    description: "Plays a track, or queues it when something is already on",
    requires: Permission.JOIN_VOICE_CHANNELS,
    executes: async (invoker, payload) => {
      await assertStreamingBinariesReady();

      const channelId = requireVoiceChannelId(
        invoker.currentVoiceChannelId,
        "You must be in a voice channel to play music.",
      );
      const sourceUrl = normalizePlayableSource(payload.query);
      const generation = playGenerations.get(channelId) ?? 0;
      const assertNotCancelled = () => {
        if (lifecycleGeneration !== lifecycle || (playGenerations.get(channelId) ?? 0) !== generation) {
          throw new Error("Playback request was cancelled.");
        }
      };
      return serializePlay(channelId, async () => {
        assertNotCancelled();
        const state = getState(channelId);
        const settings = getPlaybackSettings();
        const ytOptions = { log: ctx.logger.log, error: ctx.logger.error, debug: ctx.logger.debug, proxy: settings.proxy };

        if (isYouTubePlaylist(sourceUrl)) {
          const entries = await fetchPlaylistEntries(sourceUrl, ytOptions);
          assertNotCancelled();
          const items = entries.map((entry) => ({
            sourceUrl: entry.webpageUrl,
            title: entry.title,
            thumbnailUrl: entry.thumbnailUrl ?? null,
            invokerUserId: invoker.userId,
          }));
          const first = !state.streamActive && !state.streamStarting ? items.shift() : undefined;
          for (const item of items) enqueueSource(channelId, item);
          if (first) {
            const message = await startMusicStream(ctx, channelId, first.sourceUrl, settings, first.invokerUserId);
            return buildActionResult(ctx, message, channelId);
          }
          return buildActionResult(ctx, `Added ${items.length} tracks to the queue.`, channelId);
        }

        if (!state.streamActive && !state.streamStarting) {
          const message = await startMusicStream(ctx, channelId, sourceUrl, settings, invoker.userId);
          return buildActionResult(ctx, message, channelId);
        }

        const metadata = await fetchYouTubeMetadata(sourceUrl, ytOptions);
        assertNotCancelled();
        const resolvedUrl = isYouTubeUrl(sourceUrl) ? (metadata.webpageUrl ?? sourceUrl) : sourceUrl;
        // The previous track may have ended while yt-dlp was resolving metadata.
        if (!state.streamActive && !state.streamStarting && state.queue.length === 0) {
          const message = await startMusicStream(ctx, channelId, resolvedUrl, settings, invoker.userId);
          return buildActionResult(ctx, message, channelId);
        }
        const position = enqueueSource(channelId, {
          sourceUrl: resolvedUrl,
          title: metadata.title === sourceUrl ? formatSourceLabel(sourceUrl) : metadata.title,
          thumbnailUrl: metadata.thumbnailUrl ?? null,
          invokerUserId: invoker.userId,
        });
        return buildActionResult(ctx, `Added to queue (#${position}): ${metadata.title}`, channelId);
      });
    },
  });

  ctx.actions.register({
    name: "removeQueueItem",
    description: "Removes one track from the queue",
    requires: Permission.JOIN_VOICE_CHANNELS,
    executes: async (invoker, payload) => {
      const channelId = requireVoiceChannelId(
        invoker.currentVoiceChannelId,
        "You must be in a voice channel to edit the queue.",
      );
      const removedItem = removeQueueItem(channelId, payload.position);

      if (!removedItem) {
        throw new Error("Queue item not found.");
      }

      return buildActionResult(
        ctx,
        `Removed from queue: ${formatSourceLabel(removedItem.sourceUrl)}`,
        channelId,
      );
    },
  });

  ctx.actions.register({
    name: "reorderQueueItem",
    description: "Moves a track to another position in the queue",
    requires: Permission.JOIN_VOICE_CHANNELS,
    executes: async (invoker, payload) => {
      const channelId = requireVoiceChannelId(
        invoker.currentVoiceChannelId,
        "You must be in a voice channel to edit the queue.",
      );
      const item = reorderQueueItem(channelId, payload.itemId, payload.targetId);

      if (!item) {
        throw new Error("Queue changed; please try again.");
      }

      return buildActionResult(ctx, `Moved in queue: ${item.title}`, channelId);
    },
  });

  ctx.actions.register({
    name: "clearQueue",
    description: "Removes all queued tracks without stopping playback",
    requires: Permission.JOIN_VOICE_CHANNELS,
    executes: async (invoker) => {
      const channelId = requireVoiceChannelId(
        invoker.currentVoiceChannelId,
        "You must be in a voice channel to edit the queue.",
      );
      const state = getExistingState(channelId);
      if (state) state.queue.length = 0;

      return buildActionResult(ctx, "Cleared the queue.", channelId);
    },
  });

  ctx.actions.register({
    name: "nextMusic",
    description: "Skips to the next queued track",
    requires: Permission.JOIN_VOICE_CHANNELS,
    executes: async (invoker) => {
      await assertStreamingBinariesReady();

      const channelId = requireVoiceChannelId(
        invoker.currentVoiceChannelId,
        "You must be in a voice channel to skip music.",
      );
      const state = getState(channelId);

      if (state.streamStarting) {
        throw new Error("Music is still starting. Try again in a moment.");
      }

      if (!state.streamActive) {
        const message = await playNextInQueue(
          ctx,
          channelId,
          getPlaybackSettings(),
        );

        return buildActionResult(ctx, message, channelId);
      }

      cleanupChannel(ctx, channelId);
      playNextInQueue(ctx, channelId, getPlaybackSettings()).catch((err: unknown) =>
        ctx.logger.error("Failed to start the next track", err),
      );

      return buildActionResult(ctx, "Skipping current track...", channelId);
    },
  });

  ctx.actions.register({
    name: "jumpToQueueItem",
    description: "Plays a queued track right away",
    requires: Permission.JOIN_VOICE_CHANNELS,
    executes: async (invoker, payload) => {
      await assertStreamingBinariesReady();

      const channelId = requireVoiceChannelId(
        invoker.currentVoiceChannelId,
        "You must be in a voice channel to control the queue.",
      );
      const state = getState(channelId);
      if (state.streamStarting) {
        throw new Error("Music is still starting. Try again in a moment.");
      }
      const selectedItem = removeQueueItem(channelId, payload.position);

      if (!selectedItem) {
        throw new Error("Queue item not found.");
      }

      if (!state.streamActive) {
        const message = await startMusicStream(
          ctx,
          channelId,
          selectedItem.sourceUrl,
          getPlaybackSettings(),
          selectedItem.invokerUserId,
        );

        return buildActionResult(ctx, message, channelId);
      }

      state.queue.unshift(selectedItem);
      cleanupChannel(ctx, channelId);
      playNextInQueue(ctx, channelId, getPlaybackSettings()).catch((err: unknown) =>
        ctx.logger.error("Failed to start the selected track", err),
      );

      return buildActionResult(
        ctx,
        `Jumping to: ${formatSourceLabel(selectedItem.sourceUrl)}`,
        channelId,
      );
    },
  });

  ctx.actions.register({
    name: "setVolume",
    description: "Sets the channel's master volume, used by the next track",
    requires: Permission.JOIN_VOICE_CHANNELS,
    executes: async (invoker, payload) => {
      const channelId = requireVoiceChannelId(
        invoker.currentVoiceChannelId,
        "You must be in a voice channel to change the volume.",
      );

      if (!Number.isFinite(payload.volume)) {
        throw new Error("Volume must be a number between 0 and 100.");
      }

      const volume = Math.min(100, Math.max(0, Math.round(payload.volume)));

      getState(channelId).volume = volume;

      // ffmpeg bakes the volume filter in at spawn time, so the track already
      // playing keeps the level it started with
      return buildActionResult(
        ctx,
        `Volume set to ${volume}%. It applies from the next track.`,
        channelId,
      );
    },
  });

  ctx.actions.register({
    name: "pauseMusic",
    description: "Pauses the current track without changing the queue",
    requires: Permission.JOIN_VOICE_CHANNELS,
    executes: async (invoker) => {
      const channelId = requireVoiceChannelId(
        invoker.currentVoiceChannelId,
        "You must be in a voice channel to pause music.",
      );
      const state = getExistingState(channelId);
      if (!state?.streamActive || state.streamStarting || !state.ffmpegProcess) {
        throw new Error("There is no active track to pause.");
      }

      state.pausedAtEpochMs = Date.now();
      state.playbackGeneration++;
      const process = state.ffmpegProcess;
      state.ffmpegProcess = null;
      killMusicStream(process);
      return buildActionResult(ctx, "Paused music.", channelId);
    },
  });

  ctx.actions.register({
    name: "resumeMusic",
    description: "Resumes the paused track",
    requires: Permission.JOIN_VOICE_CHANNELS,
    executes: async (invoker) => {
      await assertStreamingBinariesReady();
      const channelId = requireVoiceChannelId(
        invoker.currentVoiceChannelId,
        "You must be in a voice channel to resume music.",
      );
      const state = getExistingState(channelId);
      if (!state?.streamActive || state.streamStarting || state.pausedAtEpochMs === null ||
          state.playbackStartedAtEpochMs === null || state.currentSourceUrl === null ||
          state.currentInvokerUserId === null) {
        throw new Error("There is no paused track to resume.");
      }

      const saved = {
        source: state.currentSourceUrl,
        currentSong: state.currentSong,
        currentSongUrl: state.currentSongUrl,
        currentInvokerUserId: state.currentInvokerUserId,
        currentThumbnailUrl: state.currentThumbnailUrl,
        currentTrackDurationSeconds: state.currentTrackDurationSeconds,
        playbackStartedAtEpochMs: state.playbackStartedAtEpochMs,
        pausedAtEpochMs: state.pausedAtEpochMs,
        audioCache: state.currentAudioCache?.isUsable() ? state.currentAudioCache : null,
      };
      const position = Math.max(0, (saved.pausedAtEpochMs - saved.playbackStartedAtEpochMs) / 1000);

      // FFmpeg uses wall-clock pacing and a comedia RTP source port. A fresh
      // stream and transport avoid catch-up bursts and stale RTP tuples.
      cleanupChannel(ctx, channelId, !!saved.audioCache);
      const message = await startMusicStream(
        ctx, channelId, saved.source, getPlaybackSettings(), saved.currentInvokerUserId,
        position,
        () => {
          state.currentSong = saved.currentSong;
          state.currentSongUrl = saved.currentSongUrl;
          state.currentSourceUrl = saved.source;
          state.currentInvokerUserId = saved.currentInvokerUserId;
          state.currentThumbnailUrl = saved.currentThumbnailUrl;
          state.currentTrackDurationSeconds = saved.currentTrackDurationSeconds;
          state.playbackStartedAtEpochMs = saved.playbackStartedAtEpochMs;
          state.pausedAtEpochMs = saved.pausedAtEpochMs;
          state.streamActive = true;
          publishPlayerState(ctx, channelId);
        },
        {
          audioCache: saved.audioCache,
          metadata: {
            title: saved.currentSong ?? saved.source,
            webpageUrl: saved.currentSongUrl ?? undefined,
            thumbnailUrl: saved.currentThumbnailUrl ?? undefined,
            durationSeconds: saved.currentTrackDurationSeconds ?? undefined,
          },
        },
      );
      return buildActionResult(ctx, message, channelId);
    },
  });

  ctx.actions.register({
    name: "stopMusic",
    description: "Stops playback and clears the channel's playback state",
    requires: Permission.JOIN_VOICE_CHANNELS,
    executes: async (invoker) => {
      const channelId = requireVoiceChannelId(
        invoker.currentVoiceChannelId,
        "You must be in a voice channel to stop music.",
      );
      const state = getExistingState(channelId);

      cancelPendingPlays(channelId);

      if (state) {
        state.endAction = "stop";
      }

      // unconditional, so a half started stream is recoverable too
      cleanupChannel(ctx, channelId);

      return buildActionResult(ctx, "Stopped music.", channelId);
    },
  });

  const registerUpdateCommand = (
    name: "update-ffmpeg" | "update-yt-dlp",
    binary: TBinaryName,
  ) =>
    ctx.commands.register({
      name,
      description: `Downloads the latest ${binary} build`,
      requires: Permission.MANAGE_PLUGINS,
      executes: async () => {
        if (isBinaryDownloading(binary)) {
          return `${binary} is already downloading. Follow it in the plugin logs.`;
        }

        downloadBinary(binary, ctx.logger)
          .then(async () => {
            ctx.logger.log(`Updated ${binary} to the latest build`);

            // a manual download is also how you recover from a failed bootstrap
            binariesInitError = null;
            binariesReady = await areRequiredBinariesPresent();
          })
          .catch((err: unknown) =>
            ctx.logger.error(`Failed to update ${binary}`, err),
          );

        return `Downloading the latest ${binary}. Follow it in the plugin logs.`;
      },
    });

  registerUpdateCommand("update-ffmpeg", "ffmpeg");
  registerUpdateCommand("update-yt-dlp", "yt-dlp");
};

const onUnload = (ctx: UnloadPluginContext) => {
  lifecycleGeneration++;
  for (const channelId of getChannelIds()) {
    const state = getExistingState(channelId);

    if (state) {
      state.endAction = "stop";
    }

    cleanupChannel(ctx, channelId);
  }

  clearAllChannelStates();

  ctx.logger.log("Music Bot unloaded");
};

export { onLoad, onUnload };
