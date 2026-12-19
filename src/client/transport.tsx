import type { PlayerStateSnapshot } from "../contract";
import { PauseIcon, PlayIcon, SkipIcon, StopIcon } from "./icons";

type TransportProps = {
  player: PlayerStateSnapshot;
  isBusy: boolean;
  can: { pause: boolean; resume: boolean; stop: boolean; skip: boolean };
  onPause: () => void;
  onResume: () => void;
  onStop: () => void;
  onSkip: () => void;
};

const Transport = ({ player, isBusy, can, onPause, onResume, onStop, onSkip }: TransportProps) => {
  const isPlaying = player.streamActive;
  const isPaused = player.pausedAtEpochMs !== null;
  const isLoading = player.streamStarting;
  const playLabel = isPlaying
    ? (isPaused ? "Resume playback" : "Pause playback")
    : "Play next track";

  return (
    <div className="mb-transport">
      <button
        type="button"
        className="mb-ctrl"
        title="Stop playback"
        aria-label="Stop playback"
        disabled={isBusy || (!isPlaying && !isLoading) || !can.stop}
        onClick={onStop}
      >
        <StopIcon size={22} />
      </button>

      <button
        type="button"
        className="mb-ctrl mb-ctrl-main"
        title={playLabel}
        aria-label={playLabel}
        disabled={isBusy || isLoading || (isPlaying
          ? (isPaused ? !can.resume : !can.pause)
          : (!can.skip || player.queue.length === 0))}
        onClick={isPlaying ? (isPaused ? onResume : onPause) : onSkip}
      >
        {isPlaying && !isPaused ? <PauseIcon size={20} /> : <PlayIcon size={22} />}
      </button>

      <button
        type="button"
        className="mb-ctrl"
        title="Skip to the next track"
        aria-label="Skip to the next track"
        disabled={isBusy || !can.skip || (!isPlaying && player.queue.length === 0)}
        onClick={onSkip}
      >
        <SkipIcon size={22} />
      </button>
    </div>
  );
};

export { Transport };