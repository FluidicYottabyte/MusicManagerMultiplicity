"use client";

import { useState } from "react";

interface SoulseekTrack {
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

type DownloadPhase = "queuing" | "downloading" | "importing" | "done" | "error";

interface DownloadEntry {
  phase: DownloadPhase;
  percent: number;
  reason?: string;
}

type StatusResponse = {
  ok: boolean;
  status?: "queued" | "downloading" | "succeeded" | "failed" | "not_found";
  size?: number;
  bytesTransferred?: number;
  reason?: string;
};

const STATUS_POLL_INTERVAL_MS = 2000;
const STATUS_MAX_WAIT_MS = 20 * 60 * 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatSize(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatLength(seconds: number | null): string {
  if (seconds === null) return "—";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

function formatSpeed(bytesPerSecond: number): string {
  return `${(bytesPerSecond / 1024).toFixed(0)} KB/s`;
}

function trackKey(track: SoulseekTrack): string {
  return `${track.username} ${track.filename}`;
}

export function SoulseekSearch() {
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tracks, setTracks] = useState<SoulseekTrack[] | null>(null);
  const [downloads, setDownloads] = useState<Record<string, DownloadEntry>>({});

  function setDownload(key: string, entry: DownloadEntry) {
    setDownloads((prev) => ({ ...prev, [key]: entry }));
  }

  async function handleSearch(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) return;

    setSearching(true);
    setError(null);
    setDownloads({});
    try {
      const res = await fetch("/api/soulseek/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: trimmed }),
      });
      const data = (await res.json()) as { ok: boolean; tracks?: SoulseekTrack[]; reason?: string };
      if (data.ok && data.tracks) {
        setTracks(data.tracks);
      } else {
        setError(data.reason ?? "Search failed");
        setTracks(null);
      }
    } catch {
      setError("Network error");
      setTracks(null);
    } finally {
      setSearching(false);
    }
  }

  async function handleDownload(track: SoulseekTrack) {
    const key = trackKey(track);
    setDownload(key, { phase: "queuing", percent: 0 });

    try {
      const res = await fetch("/api/soulseek/download", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: track.username, filename: track.filename, size: track.size }),
      });
      const data = (await res.json()) as { ok: boolean; reason?: string };
      if (!data.ok) {
        setDownload(key, { phase: "error", percent: 0, reason: data.reason ?? "Failed to queue download" });
        return;
      }
    } catch {
      setDownload(key, { phase: "error", percent: 0, reason: "Network error" });
      return;
    }

    setDownload(key, { phase: "downloading", percent: 0 });
    await pollUntilImported(track, key);
  }

  async function pollUntilImported(track: SoulseekTrack, key: string) {
    const deadline = Date.now() + STATUS_MAX_WAIT_MS;

    while (Date.now() < deadline) {
      await sleep(STATUS_POLL_INTERVAL_MS);

      let data: StatusResponse;
      try {
        const res = await fetch(
          `/api/soulseek/status?username=${encodeURIComponent(track.username)}&filename=${encodeURIComponent(track.filename)}`
        );
        data = (await res.json()) as StatusResponse;
      } catch {
        continue; // transient network error, keep polling
      }
      if (!data.ok) continue;

      if (data.status === "downloading" || data.status === "queued") {
        const percent = data.size ? Math.round(((data.bytesTransferred ?? 0) / data.size) * 100) : 0;
        setDownload(key, { phase: "downloading", percent });
        continue;
      }

      if (data.status === "failed") {
        setDownload(key, { phase: "error", percent: 0, reason: "Download failed in slskd" });
        return;
      }

      if (data.status === "succeeded") {
        setDownload(key, { phase: "importing", percent: 100 });
        try {
          const importRes = await fetch("/api/soulseek/import", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ username: track.username, filename: track.filename, size: track.size }),
          });
          const importData = (await importRes.json()) as { ok: boolean; reason?: string };
          setDownload(
            key,
            importData.ok
              ? { phase: "done", percent: 100 }
              : { phase: "error", percent: 100, reason: importData.reason ?? "Import failed" }
          );
        } catch {
          setDownload(key, { phase: "error", percent: 100, reason: "Network error during import" });
        }
        return;
      }
      // "not_found" - can happen briefly right after enqueueing; keep polling.
    }

    setDownload(key, { phase: "error", percent: 0, reason: "Timed out waiting for the download to finish" });
  }

  function buttonLabel(entry: DownloadEntry | undefined): string {
    if (!entry) return "Download";
    switch (entry.phase) {
      case "queuing":
        return "Queuing...";
      case "downloading":
        return entry.percent > 0 ? `Downloading ${entry.percent}%...` : "Downloading...";
      case "importing":
        return "Adding to library...";
      case "done":
        return "Added";
      case "error":
        return "Retry";
    }
  }

  return (
    <div>
      <form onSubmit={handleSearch} className="win-panel win-raised">
        <label htmlFor="soulseek-query">Search Soulseek</label>
        <input
          id="soulseek-query"
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Artist, song title, album..."
          disabled={searching}
        />
        <button type="submit" className="win-button small" disabled={searching || !query.trim()}>
          {searching ? "Searching..." : "Search"}
        </button>
      </form>

      {error && <div className="error-message">{error}</div>}

      {tracks && tracks.length === 0 && !error && <p>No matching audio files found.</p>}

      {tracks && tracks.length > 0 && (
        <div className="win-sunken song-list">
          <table className="rows">
            <tbody>
              {tracks.map((track) => {
                const key = trackKey(track);
                const entry = downloads[key];
                const busy = entry !== undefined && entry.phase !== "error" && entry.phase !== "done";
                return (
                  <tr key={key}>
                    <td>
                      <div>{track.displayName}</div>
                      <div className="song-row-links">
                        {track.username} · {formatSize(track.size)}
                        {track.bitRate ? ` · ${track.bitRate} kbps` : ""} · {formatLength(track.length)} ·{" "}
                        {track.hasFreeUploadSlot ? "free slot" : `queue ${track.queueLength}`} ·{" "}
                        {formatSpeed(track.uploadSpeed)}
                      </div>
                      {entry?.phase === "error" && entry.reason && (
                        <div className="song-row-links">{entry.reason}</div>
                      )}
                    </td>
                    <td className="song-row-actions">
                      <button
                        type="button"
                        className="win-button small"
                        disabled={busy || entry?.phase === "done"}
                        onClick={() => void handleDownload(track)}
                      >
                        {buttonLabel(entry)}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
