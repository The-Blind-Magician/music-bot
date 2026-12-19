import { afterEach, describe, expect, test } from "bun:test";
// Bun's module mocks are global; a distinct module URL exercises the real implementation.
// @ts-expect-error Bun supports query strings in module URLs.
import { fetchPlaylistEntries, fetchYouTubeMetadata, isYouTubePlaylist, spawnYouTubeAudioPipe } from "../src/server/yt-dlp.ts?real";

const originalSpawn = Bun.spawn;
const options = { log: () => {}, debug: () => {}, error: () => {}, proxy: "http://proxy:8080" };

afterEach(() => { (Bun as unknown as { spawn: unknown }).spawn = originalSpawn; });

describe("yt-dlp metadata", () => {
  test("extracts at most 25 radio entries with playable URLs and thumbnails", async () => {
    let command: string[] = [];
    const entries = Array.from({ length: 30 }, (_, i) => ({
      id: String(i).padStart(11, "0"), title: `Title ${i}`,
    }));
    (Bun as unknown as { spawn: unknown }).spawn = (args: { cmd: string[] }) => {
      command = args.cmd;
      return { stdout: new Response(JSON.stringify({ entries })).body, stderr: new Response("").body, exited: Promise.resolve(0), kill: () => {} };
    };
    const result = await fetchPlaylistEntries("https://youtube.com/watch?v=abc&list=RDabc&start_radio=1", options);
    expect(command).toContain("--flat-playlist");
    expect(command).toContain("--yes-playlist");
    expect(command.slice(command.indexOf("--playlist-end"), command.indexOf("--playlist-end") + 2)).toEqual(["--playlist-end", "25"]);
    expect(command).toContain("--proxy");
    expect(result).toHaveLength(25);
    expect(result[0]).toMatchObject({ title: "Title 0", webpageUrl: "https://www.youtube.com/watch?v=00000000000", thumbnailUrl: "https://i.ytimg.com/vi/00000000000/hqdefault.jpg" });
  });

  test("extracts every entry of ordinary playlists without a radio limit", async () => {
    let command: string[] = [];
    const entries = Array.from({ length: 60 }, (_, i) => ({
      id: String(i).padStart(11, "0"), title: `Title ${i}`,
    }));
    (Bun as unknown as { spawn: unknown }).spawn = (args: { cmd: string[] }) => {
      command = args.cmd;
      return { stdout: new Response(JSON.stringify({ entries })).body, stderr: new Response("").body, exited: Promise.resolve(0), kill: () => {} };
    };
    for (const url of ["https://youtube.com/playlist?list=PLabc", "https://youtube.com/watch?v=abc&list=RDabc"]) {
      const result = await fetchPlaylistEntries(url, options);
      expect(command).toContain("--yes-playlist");
      expect(command).not.toContain("--playlist-end");
      expect(result).toHaveLength(60);
      expect(result[59]).toMatchObject({ title: "Title 59", webpageUrl: "https://www.youtube.com/watch?v=00000000059" });
    }
  });

  test("limits radio links without a list parameter before filtering unavailable entries", async () => {
    let command: string[] = [];
    const entries = Array.from({ length: 30 }, (_, i) => i === 1 ? null : ({
      id: String(i).padStart(11, "0"), title: `Title ${i}`,
    }));
    (Bun as unknown as { spawn: unknown }).spawn = (args: { cmd: string[] }) => {
      command = args.cmd;
      return { stdout: new Response(JSON.stringify({ entries })).body, stderr: new Response("").body, exited: Promise.resolve(0), kill: () => {} };
    };
    const result = await fetchPlaylistEntries("https://music.youtube.com/watch?v=abcdefghijk&start_radio=1", options);
    expect(command.slice(command.indexOf("--playlist-end"), command.indexOf("--playlist-end") + 2)).toEqual(["--playlist-end", "25"]);
    expect(command.at(-1)).toBe("https://music.youtube.com/watch?v=abcdefghijk&start_radio=1&list=RDabcdefghijk");
    expect(result).toHaveLength(24);
    expect(result.at(-1)?.title).toBe("Title 24");
  });

  test("reports playlists with no playable tracks", async () => {
    (Bun as unknown as { spawn: unknown }).spawn = () => ({
      stdout: new Response(JSON.stringify({ entries: [null, { title: "Unavailable" }] })).body,
      stderr: new Response("").body, exited: Promise.resolve(0), kill: () => {},
    });
    await expect(fetchPlaylistEntries("https://youtube.com/playlist?list=PLempty", options)).rejects.toThrow("playlist contained no playable tracks");
  });

  test("resolves search result URLs and avoids streaming an entire playlist", async () => {
    const commands: string[][] = [];
    (Bun as unknown as { spawn: unknown }).spawn = (args: { cmd: string[] }) => {
      commands.push(args.cmd);
      return { stdout: new Response(JSON.stringify({ entries: [{ title: "Result", id: "abcdefghijk" }] })).body, stderr: new Response("").body, exited: Promise.resolve(0), kill: () => {} };
    };
    expect(await fetchYouTubeMetadata("ytsearch:result", options)).toMatchObject({ title: "Result", webpageUrl: "https://www.youtube.com/watch?v=abcdefghijk" });
    await spawnYouTubeAudioPipe("https://youtube.com/watch?v=abc&list=RDabc", options);
    expect(commands[0]).toContain("--no-playlist");
    expect(commands[1]).toContain("--no-playlist");
  });

  test("identifies playlist and radio links without treating unrelated videos or hosts as playlists", () => {
    expect(isYouTubePlaylist("https://music.youtube.com/watch?v=abc&list=RDabc")).toBe(true);
    expect(isYouTubePlaylist("https://youtube.com/playlist?list=PLabc")).toBe(true);
    expect(isYouTubePlaylist("https://youtu.be/abc?list=PLabc")).toBe(true);
    expect(isYouTubePlaylist("https://music.youtube.com/watch?v=abc&start_radio=1")).toBe(true);
    expect(isYouTubePlaylist("https://youtube.com/watch?v=abc")).toBe(false);
    expect(isYouTubePlaylist("https://youtube.com/playlist?list=")).toBe(false);
    expect(isYouTubePlaylist("https://youtube.com.example.org/?list=RDabc")).toBe(false);
    expect(isYouTubePlaylist("ytsearch:some playlist")).toBe(false);
  });

  test("recognizes live metadata even when a duration is reported", async () => {
    (Bun as unknown as { spawn: unknown }).spawn = () => ({
      stdout: new Response(JSON.stringify({ title: "Live", duration: 100, live_status: "is_live" })).body,
      stderr: new Response("").body, exited: Promise.resolve(0), kill: () => {},
    });
    expect(await fetchYouTubeMetadata("https://youtube.com/watch?v=live", options)).toMatchObject({ isLive: true, durationSeconds: 100 });
  });
});