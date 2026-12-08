import { randomUUID } from "node:crypto";
import path from "node:path";

// Client for the slskd (https://github.com/slskd/slskd) REST API. slskd is a
// headless Soulseek daemon we talk to over HTTP - it owns the actual peer
// connection, we just start searches and queue downloads through it.
// Expected to be reachable at SLSKD_URL (e.g. a docker-compose service like
// http://slskd:5030) and, if it has an API key configured, SLSKD_API_KEY.

const SEARCH_POLL_INTERVAL_MS = 700;
const SEARCH_MAX_WAIT_MS = 12_000;
// Matches uploadSong.ts's ALLOWED_EXTENSIONS - no point surfacing search
// results that the import pipeline would just reject afterwards.
const AUDIO_EXTENSIONS = new Set(["mp3", "m4a", "aac", "flac", "wav", "ogg", "aiff", "aif"]);

// The path slskd's own Downloads directory is mounted at *inside its
// container* - fixed by us via the SLSKD_DOWNLOADS_DIR env var passed to
// the slskd container itself (see deploy docs), so it's safe to hardcode
// here rather than discover it.
const SLSKD_CONTAINER_DOWNLOADS_ROOT = "/downloads";

export interface SlskdFile {
  filename: string;
  size: number;
  extension: string | null;
  bitRate: number | null;
  sampleRate: number | null;
  length: number | null;
  isVariableBitRate: boolean | null;
}

interface SlskdSearchResponse {
  username: string;
  hasFreeUploadSlot: boolean;
  uploadSpeed: number;
  queueLength: number;
  fileCount: number;
  files: SlskdFile[];
}

interface SlskdSearchState {
  id: string;
  isComplete: boolean;
}

export interface SoulseekTrack {
  username: string;
  filename: string;
  displayName: string;
  size: number;
  extension: string | null;
  bitRate: number | null;
  sampleRate: number | null;
  length: number | null;
  hasFreeUploadSlot: boolean;
  uploadSpeed: number;
  queueLength: number;
}

function baseUrl(): string {
  const url = process.env.SLSKD_URL;
  if (!url) throw new Error("SLSKD_URL is not configured");
  return url.replace(/\/+$/, "");
}

async function slskdFetch(endpoint: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  headers.set("Content-Type", "application/json");
  if (process.env.SLSKD_API_KEY) headers.set("X-API-Key", process.env.SLSKD_API_KEY);

  let res: Response;
  try {
    res = await fetch(`${baseUrl()}${endpoint}`, { ...init, headers, cache: "no-store" });
  } catch {
    throw new Error("Could not reach slskd. Is it running and is SLSKD_URL correct?");
  }
  if (!res.ok) {
    throw new Error(`slskd request failed: ${res.status} ${res.statusText}`);
  }
  return res;
}

// slskd shares filenames as the full remote path (Windows-style, backslash
// separated) from the uploader's machine, e.g. "@@abcd\Music\Album\01 Song.mp3".
// We keep that full path for download requests but show only the last
// segment to the user.
function baseName(filename: string): string {
  const parts = filename.split(/[/\\]/);
  return parts[parts.length - 1] || filename;
}

export async function searchSoulseek(searchText: string): Promise<SoulseekTrack[]> {
  const id = randomUUID();
  await slskdFetch("/api/v0/searches", {
    method: "POST",
    body: JSON.stringify({ id, searchText }),
  });

  const deadline = Date.now() + SEARCH_MAX_WAIT_MS;
  for (;;) {
    const stateRes = await slskdFetch(`/api/v0/searches/${id}`);
    const state = (await stateRes.json()) as SlskdSearchState;
    if (state.isComplete || Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, SEARCH_POLL_INTERVAL_MS));
  }

  const responsesRes = await slskdFetch(`/api/v0/searches/${id}/responses`);
  const responses = (await responsesRes.json()) as SlskdSearchResponse[];

  // Best-effort cleanup; slskd will eventually garbage-collect old searches
  // on its own, but there's no reason to leave them around.
  slskdFetch(`/api/v0/searches/${id}`, { method: "DELETE" }).catch(() => {});

  const tracks: SoulseekTrack[] = [];
  for (const response of responses) {
    for (const file of response.files) {
      const ext = (file.extension || baseName(file.filename).split(".").pop() || "").toLowerCase();
      if (!AUDIO_EXTENSIONS.has(ext)) continue;
      tracks.push({
        username: response.username,
        filename: file.filename,
        displayName: baseName(file.filename),
        size: file.size,
        extension: ext || null,
        bitRate: file.bitRate,
        sampleRate: file.sampleRate,
        length: file.length,
        hasFreeUploadSlot: response.hasFreeUploadSlot,
        uploadSpeed: response.uploadSpeed,
        queueLength: response.queueLength,
      });
    }
  }

  tracks.sort((a, b) => {
    if (a.hasFreeUploadSlot !== b.hasFreeUploadSlot) return a.hasFreeUploadSlot ? -1 : 1;
    return b.uploadSpeed - a.uploadSpeed;
  });

  return tracks;
}

export async function queueSoulseekDownload(username: string, filename: string, size: number): Promise<void> {
  await slskdFetch(`/api/v0/transfers/downloads/${encodeURIComponent(username)}`, {
    method: "POST",
    body: JSON.stringify([{ filename, size }]),
  });
}

interface SlskdTransfer {
  filename: string;
  state: string;
  size: number;
  bytesTransferred: number;
}

interface SlskdUserDownloadsResponse {
  username: string;
  directories: { directory: string; fileCount: number; files: SlskdTransfer[] }[];
}

export type DownloadStatus = "queued" | "downloading" | "succeeded" | "failed" | "not_found";

/**
 * slskd's `state` is a flags enum serialized as a comma-joined string (e.g.
 * "Completed, Succeeded", "Completed, Errored", "InProgress"). We only need
 * to bucket it, not fully parse it.
 */
function classifyTransferState(state: string): DownloadStatus {
  if (state.includes("Succeeded")) return "succeeded";
  if (state.includes("Completed")) return "failed";
  if (state.includes("InProgress") || state.includes("Initializing")) return "downloading";
  return "queued";
}

export async function getDownloadStatus(
  username: string,
  filename: string
): Promise<{ status: DownloadStatus; size: number; bytesTransferred: number }> {
  const res = await slskdFetch(`/api/v0/transfers/downloads/${encodeURIComponent(username)}`);
  const data = (await res.json()) as SlskdUserDownloadsResponse;
  const transfer = data.directories.flatMap((d) => d.files).find((f) => f.filename === filename);
  if (!transfer) return { status: "not_found", size: 0, bytesTransferred: 0 };

  return { status: classifyTransferState(transfer.state), size: transfer.size, bytesTransferred: transfer.bytesTransferred };
}

interface SlskdFilesystemFile {
  name: string;
  fullName: string;
  length: number;
}

interface SlskdFilesystemDirectory {
  name: string;
  fullName: string;
  files: SlskdFilesystemFile[] | null;
  directories: SlskdFilesystemDirectory[] | null;
}

function collectFiles(dir: SlskdFilesystemDirectory, out: SlskdFilesystemFile[]): void {
  for (const file of dir.files ?? []) out.push(file);
  for (const sub of dir.directories ?? []) collectFiles(sub, out);
}

/**
 * Finds where slskd actually saved a completed download and translates its
 * container-internal path to the host path this app can read directly
 * (both processes see the same bind-mounted directory - see SLSKD_DOWNLOADS_DIR
 * in .env.example and the deploy docs). Matches by basename + exact size
 * rather than trying to replicate slskd's subdirectory-naming rules
 * ourselves, since those come from slskd's own (configurable) template.
 */
export async function locateDownloadedFile(remoteFilename: string, expectedSize: number): Promise<string | null> {
  const downloadsRoot = process.env.SLSKD_DOWNLOADS_DIR;
  if (!downloadsRoot) throw new Error("SLSKD_DOWNLOADS_DIR is not configured");

  const res = await slskdFetch("/api/v0/files/downloads/directories?recursive=true");
  const tree = (await res.json()) as SlskdFilesystemDirectory;

  const files: SlskdFilesystemFile[] = [];
  collectFiles(tree, files);

  const targetName = baseName(remoteFilename);
  const match = files.find((f) => f.name === targetName && f.length === expectedSize);
  if (!match) return null;

  const relative = path.posix.relative(SLSKD_CONTAINER_DOWNLOADS_ROOT, match.fullName.replace(/\\/g, "/"));
  if (relative.startsWith("..")) return null;

  return path.join(downloadsRoot, relative);
}
