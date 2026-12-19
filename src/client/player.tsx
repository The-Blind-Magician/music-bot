import {
  iconButtonVariants,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@sharkord/ui";
import type { CSSProperties } from "react";
import { memo, useEffect, useState } from "react";
import {
  MuteIcon,
  NoteIcon,
  SearchIcon,
  VolumeIcon,
} from "./icons";
import { Queue } from "./queue";
import { useUserName } from "./store";
import { panelStyle } from "./styles";
import { Transport } from "./transport";
import { formatDuration, usePlayer } from "./use-player";

type PlayerPanelProps = {
  controller: ReturnType<typeof usePlayer>;
};

const PlayerPanel = ({ controller }: PlayerPanelProps) => {
  const {
    can,
    clearQueue,
    elapsedSeconds,
    error,
    isBusy,
    jumpTo,
    pause,
    play,
    player,
    progressPercent,
    remove,
    reorder,
    resume,
    setVolume,
    skip,
    stop,
  } = controller;
  const [query, setQuery] = useState("");
  // held locally while dragging, so the slider does not fight its own pushes
  const [volume, setVolumeDraft] = useState(player.volume);

  const addedBy = useUserName(player.currentInvokerUserId);

  useEffect(() => setVolumeDraft(player.volume), [player.volume]);

  const isPlaying = player.streamActive;
  const isPaused = player.pausedAtEpochMs !== null;
  const isLoading = player.streamStarting;
  const canSubmit = query.trim() !== "" && !isBusy && can.play;

  const submit = () => {
    if (!canSubmit) return;

    play(query.trim());
    setQuery("");
  };

  const title = isPlaying
    ? (player.currentSong ?? "Unknown track")
    : isLoading
      ? "Starting playback..."
      : "Nothing playing";

  return (
    <div className="mb-panel">
      <div className="mb-search">
        <div className="mb-search-field">
          <SearchIcon />
          <input
            className="mb-search-input"
            value={query}
            placeholder="Search or paste a link"
            aria-label="Search or paste a link"
            disabled={!can.play}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;

              event.preventDefault();
              submit();
            }}
          />
        </div>

        <button
          type="button"
          className="mb-add"
          disabled={!canSubmit}
          onClick={submit}
        >
          {isPlaying || isLoading ? "Queue" : "Play"}
        </button>
      </div>

      <div className="mb-hero">
        <div className="mb-art">
          {player.currentThumbnailUrl ? (
            <img src={player.currentThumbnailUrl} alt="" />
          ) : (
            <span className="mb-art-fallback">
              <NoteIcon size={34} />
            </span>
          )}
        </div>

        <div>
          {isPlaying && player.currentSongUrl ? (
            <a className="mb-eyebrow mb-link" href={player.currentSongUrl} target="_blank" rel="noopener noreferrer">
              {isPaused ? "Paused" : "Now playing"}
            </a>
          ) : (
            <div className={isPlaying ? "mb-eyebrow" : "mb-eyebrow mb-eyebrow-idle"}>
              {isPlaying ? (isPaused ? "Paused" : "Now playing") : "Idle"}
            </div>
          )}
          <div className="mb-title">
            {isPlaying && player.currentSongUrl ? (
              <a className="mb-link" href={player.currentSongUrl} target="_blank" rel="noopener noreferrer">{title}</a>
            ) : title}
          </div>
          <div className="mb-sub">
            {!can.play
              ? "You cannot control the player"
              : isPlaying && addedBy
                ? `Added by ${addedBy}`
                : "Search above to start the queue"}
          </div>
        </div>
      </div>

      <div className="mb-progress">
        <div className="mb-bar">
          <div
            className="mb-bar-fill"
            style={{ width: `${progressPercent}%` }}
          />
        </div>
        <div className="mb-times">
          <span>{formatDuration(elapsedSeconds)}</span>
          <span>{formatDuration(player.currentTrackDurationSeconds)}</span>
        </div>
      </div>

      <div className="mb-controls">
        <Transport
          player={player}
          isBusy={isBusy}
          can={can}
          onPause={pause}
          onResume={resume}
          onStop={stop}
          onSkip={skip}
        />

        <div className="mb-volume">
          {volume === 0 ? <MuteIcon /> : <VolumeIcon />}
          <input
            className="mb-volume-input"
            type="range"
            min={0}
            max={100}
            value={volume}
            style={{ "--mb-volume": `${volume}%` } as CSSProperties}
            aria-label="Master volume"
            title={`Master volume ${volume}% — applies from the next track`}
            disabled={!can.volume}
            onChange={(event) => setVolumeDraft(Number(event.target.value))}
            onPointerUp={() => setVolume(volume)}
            onKeyUp={() => setVolume(volume)}
          />
        </div>
      </div>

      {error ? <div className="mb-note">{error}</div> : null}

      {player.queue.length > 0 ? (
        <Queue
          queue={player.queue}
          isBusy={isBusy}
          canJump={can.jump}
          canRemove={can.remove}
          canClear={can.clear}
          canReorder={can.reorder}
          onJump={jumpTo}
          onRemove={remove}
          onClear={clearQueue}
          onReorder={reorder}
        />
      ) : (
        <div className="mb-empty">The queue is empty.</div>
      )}
    </div>
  );
};

const Player = memo(() => {
  const [open, setOpen] = useState(false);
  const controller = usePlayer();

  // every control needs a voice channel to act on, so out of one there is
  // nothing the panel could do: the whole button goes away
  if (controller.isDisconnected) return null;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={iconButtonVariants({ variant: "ghost", size: "sm" })}
          aria-label="Music player"
        >
          <NoteIcon />
          {controller.player.streamActive && controller.player.pausedAtEpochMs === null ? <span className="mb-dot" /> : null}
        </button>
      </PopoverTrigger>

      <PopoverContent align="end" style={panelStyle}>
        <PlayerPanel controller={controller} />
      </PopoverContent>
    </Popover>
  );
});

export { Player };
