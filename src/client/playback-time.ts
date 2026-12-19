import type { PlayerStateSnapshot } from "../contract";

const getElapsedSeconds = (player: PlayerStateSnapshot, now: number): number | null => {
  if (!player.streamActive || player.playbackStartedAtEpochMs === null) return null;

  const elapsed = Math.max(0, Math.floor(
    ((player.pausedAtEpochMs ?? now) - player.playbackStartedAtEpochMs) / 1000,
  ));
  return player.currentTrackDurationSeconds === null
    ? elapsed
    : Math.min(elapsed, player.currentTrackDurationSeconds);
};

export { getElapsedSeconds };