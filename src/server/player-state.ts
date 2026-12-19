import type {
  AppData,
  PlainTransport,
  Producer,
  Router,
  TExternalStreamHandle,
} from "@sharkord/plugin-sdk";
import type { PlayerQueueEntry, PlayerStateSnapshot } from "../contract";
import type { TMusicStreamResult } from "./ffmpeg";
import type { AudioCache } from "./audio-cache";

type TQueueItem = {
  id: string;
  sourceUrl: string;
  title: string;
  thumbnailUrl: string | null;
  invokerUserId: number;
};

type ChannelStreamState = {
  ffmpegProcess: TMusicStreamResult["process"] | null;
  audioProducer: Producer | null;
  audioTransport: PlainTransport<AppData> | null;
  router: Router<AppData> | null;
  streamHandle: TExternalStreamHandle | null;
  routerCloseHandler: ((...args: unknown[]) => void) | null;
  producerCloseHandler: ((...args: unknown[]) => void) | null;
  currentSong: string | null;
  currentSongUrl: string | null;
  currentSourceUrl: string | null;
  currentAudioCache: AudioCache | null;
  currentInvokerUserId: number | null;
  currentThumbnailUrl: string | null;
  streamActive: boolean;
  streamStarting: boolean;
  pausedAtEpochMs: number | null;
  playbackGeneration: number;
  playbackStartedAtEpochMs: number | null;
  currentTrackDurationSeconds: number | null;
  volume: number;
  queue: TQueueItem[];
  endAction: "none" | "next" | "stop";
};

const DEFAULT_VOLUME = 50;

const channelStreams = new Map<number, ChannelStreamState>();

const createInitialState = (): ChannelStreamState => ({
  ffmpegProcess: null,
  audioProducer: null,
  audioTransport: null,
  router: null,
  streamHandle: null,
  routerCloseHandler: null,
  producerCloseHandler: null,
  currentSong: null,
  currentSongUrl: null,
  currentSourceUrl: null,
  currentAudioCache: null,
  currentInvokerUserId: null,
  currentThumbnailUrl: null,
  streamActive: false,
  streamStarting: false,
  pausedAtEpochMs: null,
  playbackGeneration: 0,
  playbackStartedAtEpochMs: null,
  currentTrackDurationSeconds: null,
  volume: DEFAULT_VOLUME,
  queue: [],
  endAction: "none",
});

const getState = (channelId: number): ChannelStreamState => {
  let state = channelStreams.get(channelId);

  if (!state) {
    state = createInitialState();
    channelStreams.set(channelId, state);
  }

  return state;
};

const getExistingState = (channelId: number): ChannelStreamState | undefined =>
  channelStreams.get(channelId);

const formatSourceLabel = (sourceUrl: string): string => {
  if (sourceUrl.startsWith("ytsearch:")) {
    return sourceUrl.slice("ytsearch:".length);
  }

  return sourceUrl;
};

const enqueueSource = (
  channelId: number,
  item: Omit<TQueueItem, "id">,
): number => {
  const state = getState(channelId);
  state.queue.push({ ...item, id: crypto.randomUUID() });
  return state.queue.length;
};

const takeNextFromQueue = (channelId: number): TQueueItem | null => {
  const state = getState(channelId);

  return state.queue.shift() ?? null;
};

const removeQueueItem = (
  channelId: number,
  position: number,
): TQueueItem | null => {
  const state = getState(channelId);
  const queueIndex = position - 1;

  if (
    !Number.isInteger(position) ||
    queueIndex < 0 ||
    queueIndex >= state.queue.length
  ) {
    return null;
  }

  const [removedItem] = state.queue.splice(queueIndex, 1);

  return removedItem ?? null;
};

const reorderQueueItem = (
  channelId: number,
  itemId: string,
  targetId: string,
): TQueueItem | null => {
  const state = getExistingState(channelId);
  if (!state) return null;

  const from = state.queue.findIndex((item) => item.id === itemId);
  const to = state.queue.findIndex((item) => item.id === targetId);
  if (from < 0 || to < 0) return null;

  const [item] = state.queue.splice(from, 1);
  if (!item) return null;
  state.queue.splice(to, 0, item);
  return item;
};

const buildQueueEntries = (state: ChannelStreamState): PlayerQueueEntry[] =>
  state.queue.map((item, index) => ({
    id: item.id,
    position: index + 1,
    label: item.title,
    url: /^https?:\/\//i.test(item.sourceUrl) ? item.sourceUrl : null,
    thumbnailUrl: item.thumbnailUrl,
    invokerUserId: item.invokerUserId,
  }));

const emptyPlayerStateSnapshot = (): PlayerStateSnapshot => ({
  currentSong: null,
  currentSongUrl: null,
  currentInvokerUserId: null,
  currentThumbnailUrl: null,
  streamActive: false,
  streamStarting: false,
  pausedAtEpochMs: null,
  playbackStartedAtEpochMs: null,
  currentTrackDurationSeconds: null,
  volume: DEFAULT_VOLUME,
  queue: [],
});

const getPlayerStateSnapshot = (
  channelId?: number | null,
): PlayerStateSnapshot => {
  const state = channelId ? getExistingState(channelId) : undefined;

  if (!state) {
    return emptyPlayerStateSnapshot();
  }

  return {
    currentSong: state.currentSong,
    currentSongUrl: state.currentSongUrl,
    currentInvokerUserId: state.currentInvokerUserId,
    currentThumbnailUrl: state.currentThumbnailUrl,
    streamActive: state.streamActive,
    streamStarting: state.streamStarting,
    pausedAtEpochMs: state.pausedAtEpochMs,
    playbackStartedAtEpochMs: state.playbackStartedAtEpochMs,
    currentTrackDurationSeconds: state.currentTrackDurationSeconds,
    volume: state.volume,
    queue: buildQueueEntries(state),
  };
};

const getChannelIds = (): number[] => Array.from(channelStreams.keys());

const clearAllChannelStates = (): void => {
  for (const state of channelStreams.values()) state.currentAudioCache?.dispose();
  channelStreams.clear();
};

export {
  clearAllChannelStates,
  DEFAULT_VOLUME,
  emptyPlayerStateSnapshot,
  enqueueSource,
  formatSourceLabel,
  getChannelIds,
  getExistingState,
  getPlayerStateSnapshot,
  getState,
  removeQueueItem,
  reorderQueueItem,
  takeNextFromQueue,
};
export type { ChannelStreamState, TQueueItem };
