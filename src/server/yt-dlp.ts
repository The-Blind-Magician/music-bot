import { getCookiesPath, getYtDlpBinaryPath } from "./paths";
import { pathExists } from "./downloads";

type TYtDlpMetadataResult = {
  title: string;
  thumbnailUrl?: string;
  durationSeconds?: number;
  webpageUrl?: string;
  isLive?: boolean;
};

type TYtDlpPlaylistEntry = TYtDlpMetadataResult & { webpageUrl: string };

type TYtDlpOptions = {
  log: (...messages: unknown[]) => void;
  debug: (...messages: unknown[]) => void;
  error: (...messages: unknown[]) => void;
  proxy?: string;
};

const YT_DLP_COMMAND_TIMEOUT_MS = 25000;
const YT_DLP_PLAYLIST_TIMEOUT_MS = 5 * 60 * 1000;
const YT_DLP_HEARTBEAT_MS = 5000;
const YT_DLP_SOCKET_TIMEOUT_SECONDS = 15;
const YT_DLP_FORCE_KILL_TIMEOUT_MS = 1500;

const terminateYtDlp = (process: ReturnType<typeof Bun.spawn>): void => {
  try {
    process.kill("SIGTERM");
  } catch {}

  setTimeout(() => {
    try {
      process.kill("SIGKILL");
    } catch {}
  }, YT_DLP_FORCE_KILL_TIMEOUT_MS);
};

const logYtDlpLine = (line: string, options: TYtDlpOptions): void => {
  if (line.startsWith("ERROR:")) {
    options.error("[yt-dlp]", line);

    return;
  }

  if (line.startsWith("WARNING:")) {
    options.log("[yt-dlp]", line);

    return;
  }

  options.debug("[yt-dlp]", line);
};

/** progress rewrites the line with \r, so both terminators split output */
const logYtDlpOutput = (text: string, options: TYtDlpOptions): void => {
  for (const line of text.split(/\r\n|[\n\r]/)) {
    const trimmedLine = line.trim();

    if (trimmedLine) logYtDlpLine(trimmedLine, options);
  }
};

const isYouTubeUrl = (url: string): boolean =>
  url.includes("youtube.com") ||
  url.includes("youtu.be") ||
  url.startsWith("ytsearch:");

const isYouTubePlaylist = (sourceUrl: string): boolean => {
  try {
    const url = new URL(sourceUrl);
    const host = url.hostname.toLowerCase();
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      (host === "youtu.be" || host === "youtube.com" || host.endsWith(".youtube.com")) &&
      (!!url.searchParams.get("list") || url.searchParams.has("start_radio"))
    );
  } catch {
    return false;
  }
};

// yt-dlp selects its video extractor without a list parameter, even when
// start_radio is present. The RD<video ID> mix starts a radio from that video.
const radioPlaylistUrl = (sourceUrl: string): string => {
  const url = new URL(sourceUrl);
  if (!url.searchParams.has("start_radio") || url.searchParams.get("list")) return sourceUrl;
  const segments = url.pathname.split("/").filter(Boolean);
  const videoId = url.searchParams.get("v") ??
    (url.hostname.toLowerCase() === "youtu.be" ? segments[0] :
      ["shorts", "live", "embed"].includes(segments[0] ?? "") ? segments[1] : undefined);
  if (!videoId || !/^[\w-]{11}$/.test(videoId)) return sourceUrl;
  url.searchParams.set("list", `RD${videoId}`);
  return url.href;
};

const getYtDlpBaseArgs = async (options: TYtDlpOptions, args?: string[]): Promise<string[]> => {
  const cookiesPath = getCookiesPath();
  const cookiesArgs = (await pathExists(cookiesPath))
    ? ["--cookies", cookiesPath]
    : [];
  const proxyArgs = options.proxy ? ["--proxy", options.proxy] : [];

  const baseArgs = [
    "--js-runtimes",
    "bun",
    "--no-warnings",
    "--socket-timeout",
    String(YT_DLP_SOCKET_TIMEOUT_SECONDS),
    ...cookiesArgs,
    ...proxyArgs,
    ...(args ?? []),
  ];

  options.log(`Yt-dlp base arguments:`, baseArgs.join(" "));

  return baseArgs;
};

const runYtDlp = async (
  cmd: string[],
  label: string,
  options: TYtDlpOptions,
  timeoutMs = YT_DLP_COMMAND_TIMEOUT_MS,
): Promise<{ stdout: string; stderr: string; exitCode: number }> => {
  options.log(`[yt-dlp] starting ${label}`);

  const proc = Bun.spawn({
    cmd,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });

  const startedAt = Date.now();
  const heartbeatId = setInterval(() => {
    const elapsedSeconds = Math.floor((Date.now() - startedAt) / 1000);

    options.log(`[yt-dlp] still running (${label}) after ${elapsedSeconds}s`);
  }, YT_DLP_HEARTBEAT_MS);

  let timeoutId: ReturnType<typeof setTimeout> | null = null;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      options.error(
        `[yt-dlp] ${label} timed out after ${timeoutMs}ms`,
      );

      terminateYtDlp(proc);

      reject(
        new Error(
          `yt-dlp ${label} timed out after ${timeoutMs}ms`,
        ),
      );
    }, timeoutMs);
  });

  const commandPromise = Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]).then(([stdout, stderr, exitCode]) => ({ stdout, stderr, exitCode }));

  try {
    const { stdout, stderr, exitCode } = await Promise.race([
      commandPromise,
      timeoutPromise,
    ]);

    logYtDlpOutput(stderr, options);

    options.log(`[yt-dlp] ${label} finished with exit code ${exitCode}`);

    return { stdout, stderr, exitCode };
  } finally {
    clearInterval(heartbeatId);

    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
};

type TRawMetadata = {
  title?: unknown;
  thumbnail?: unknown;
  duration?: unknown;
  webpage_url?: unknown;
  url?: unknown;
  id?: unknown;
  is_live?: unknown;
  live_status?: unknown;
  entries?: Array<TRawMetadata | null>;
};

const toHttpUrl = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
};

const metadataFromEntry = (
  metadata: TRawMetadata,
  fallback: string,
  youtubeEntry = false,
): TYtDlpMetadataResult => {
  const videoUrl =
    youtubeEntry && typeof metadata.id === "string" && /^[\w-]{11}$/.test(metadata.id)
      ? `https://www.youtube.com/watch?v=${metadata.id}`
      : undefined;
  const webpageUrl =
    toHttpUrl(metadata.webpage_url) ?? toHttpUrl(metadata.url) ?? videoUrl ?? toHttpUrl(fallback);
  const title =
    typeof metadata.title === "string" && metadata.title.trim()
      ? metadata.title.trim()
      : fallback;
  const thumbnailUrl =
    toHttpUrl(metadata.thumbnail) ??
    (videoUrl ? `https://i.ytimg.com/vi/${metadata.id}/hqdefault.jpg` : undefined);
  const durationSeconds =
    typeof metadata.duration === "number" && Number.isFinite(metadata.duration)
      ? Math.max(0, Math.floor(metadata.duration))
      : undefined;
  const isLive = metadata.is_live === true || metadata.live_status === "is_live";
  return { title, thumbnailUrl, durationSeconds, webpageUrl, isLive };
};

const parseYtDlpMetadata = (
  stdout: string,
  sourceUrl: string,
): TYtDlpMetadataResult => {
  const jsonText = stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);

  if (!jsonText) {
    return { title: sourceUrl };
  }

  const parsed = JSON.parse(jsonText) as TRawMetadata;

  const metadata = Array.isArray(parsed.entries)
    ? (parsed.entries.find(Boolean) ?? parsed)
    : parsed;

  return metadataFromEntry(metadata, sourceUrl, isYouTubeUrl(sourceUrl));
};

const fetchPlaylistEntries = async (
  sourceUrl: string,
  options: TYtDlpOptions,
): Promise<TYtDlpPlaylistEntry[]> => {
  const ytDlpPath = getYtDlpBinaryPath();
  const base = await getYtDlpBaseArgs(options);
  const isRadio = sourceUrl.toLowerCase().includes("start_radio");
  const cmd = [
    ytDlpPath,
    ...base,
    "--flat-playlist",
    "--yes-playlist",
    ...(isRadio ? ["--playlist-end", "25"] : []),
    "--skip-download",
    "--dump-single-json",
    isRadio ? radioPlaylistUrl(sourceUrl) : sourceUrl,
  ];
  options.log("Fetching YouTube metadata via yt-dlp:", sourceUrl);

  const res = await runYtDlp(cmd, "playlist URL fetch", options, YT_DLP_PLAYLIST_TIMEOUT_MS);

  if (res.exitCode !== 0) {
    throw new Error(`yt-dlp playlist URL fetch failed (exit ${res.exitCode})`);
  }

  const parsed = JSON.parse(res.stdout) as TRawMetadata;
  const rawEntries = parsed.entries ?? [];
  const entries = (isRadio ? rawEntries.slice(0, 25) : rawEntries)
    .filter((entry): entry is TRawMetadata => !!entry)
    .map((entry) => metadataFromEntry(entry, "Unknown track", true))
    .filter((entry): entry is TYtDlpPlaylistEntry => !!entry.webpageUrl);
  if (!entries.length) throw new Error("YouTube playlist contained no playable tracks.");
  return entries;
};

const fetchYouTubeMetadata = async (
  sourceUrl: string,
  options: TYtDlpOptions,
): Promise<TYtDlpMetadataResult> => {
  const ytDlpPath = getYtDlpBinaryPath();
  const base = await getYtDlpBaseArgs(options);
  const cmd = [
    ytDlpPath,
    ...base,
    "--no-playlist",
    "--dump-single-json",
    "--skip-download",
    sourceUrl,
  ];

  options.log("Fetching YouTube metadata via yt-dlp:", sourceUrl);
  try {
    const res = await runYtDlp(cmd, "metadata fetch", options);

    if (res.exitCode !== 0) {
      throw new Error(`yt-dlp metadata fetch failed (exit ${res.exitCode})`);
    }

    return parseYtDlpMetadata(res.stdout, sourceUrl);
  } catch (err) {
    options.error("Error fetching YouTube metadata:", err);
    return { title: sourceUrl, webpageUrl: toHttpUrl(sourceUrl) };
  }
};

const spawnYouTubeAudioPipe = async (
  sourceUrl: string,
  options: TYtDlpOptions,
): Promise<ReturnType<typeof Bun.spawn>> => {
  const ytDlpPath = getYtDlpBinaryPath();
  const base = await getYtDlpBaseArgs(options);

  const cmd = [
    ytDlpPath,
    ...base,
    "--no-playlist",
    "-f",
    "bestaudio/best",
    "-o",
    "-",
    sourceUrl,
  ];

  options.log("Starting yt-dlp streaming pipe:", cmd.join(" "));

  return Bun.spawn({
    cmd,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
};

export {
  fetchPlaylistEntries,
  fetchYouTubeMetadata,
  isYouTubePlaylist,
  isYouTubeUrl,
  logYtDlpLine,
  spawnYouTubeAudioPipe,
};
export type { TYtDlpMetadataResult, TYtDlpOptions };
