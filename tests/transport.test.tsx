import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { PlayerStateSnapshot } from "../src/contract";
import { getElapsedSeconds } from "../src/client/playback-time";
import { Transport } from "../src/client/transport";

const player: PlayerStateSnapshot = {
  currentSong: "Track", currentSongUrl: null, currentInvokerUserId: 7,
  currentThumbnailUrl: null, streamActive: true, streamStarting: false,
  pausedAtEpochMs: null, playbackStartedAtEpochMs: 1000,
  currentTrackDurationSeconds: 100, volume: 50, queue: [],
};
const can = { pause: true, resume: true, stop: true, skip: true };
const noop = () => {};
const render = (snapshot: PlayerStateSnapshot, permissions = can, isBusy = false) =>
  renderToStaticMarkup(<Transport player={snapshot} isBusy={isBusy} can={permissions}
    onPause={noop} onResume={noop} onStop={noop} onSkip={noop} />);

describe("transport controls", () => {
  test("renders stop, pause, and skip in that order while playing", () => {
    const html = render(player);
    const stop = html.indexOf('aria-label="Stop playback"');
    const pause = html.indexOf('aria-label="Pause playback"');
    const skip = html.indexOf('aria-label="Skip to the next track"');
    expect(stop).toBeGreaterThan(-1);
    expect(stop).toBeLessThan(pause);
    expect(pause).toBeLessThan(skip);
    expect(html).toContain('class="mb-ctrl mb-ctrl-main" title="Pause playback"');
  });

  test("shows resume when paused and respects resume permission", () => {
    const paused = { ...player, pausedAtEpochMs: 5000 };
    expect(render(paused)).toContain('aria-label="Resume playback"');
    expect(render(paused, { ...can, resume: false })).toMatch(/aria-label="Resume playback" disabled=""/);
  });

  test("offers play for an idle queue and disables it when no track is available", () => {
    const idle = { ...player, streamActive: false, playbackStartedAtEpochMs: null };
    expect(render(idle)).toMatch(/aria-label="Play next track" disabled=""/);
    const queued = { ...idle, queue: [{ id: "1", position: 1, label: "Next", url: null, thumbnailUrl: null, invokerUserId: 7 }] };
    expect(render(queued)).not.toMatch(/aria-label="Play next track" disabled=""/);
    expect(render(queued, can, true)).toMatch(/aria-label="Play next track" disabled=""/);
  });
});

describe("playback progress", () => {
  test("freezes at the pause instant, even for viewers joining later", () => {
    const paused = { ...player, pausedAtEpochMs: 5500 };
    expect(getElapsedSeconds(paused, 100_000)).toBe(4);
    expect(getElapsedSeconds(paused, 500_000)).toBe(4);
  });

  test("advances after resume and clamps to duration", () => {
    const resumed = { ...player, playbackStartedAtEpochMs: 98_000 };
    expect(getElapsedSeconds(resumed, 103_000)).toBe(5);
    expect(getElapsedSeconds(resumed, 300_000)).toBe(100);
    expect(getElapsedSeconds({ ...resumed, streamActive: false }, 300_000)).toBeNull();
  });
});