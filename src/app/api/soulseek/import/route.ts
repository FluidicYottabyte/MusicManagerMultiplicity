import { File as NodeFile } from "node:buffer";
import { readFile } from "node:fs/promises";

import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import { requireUser } from "@/lib/auth";
import { ensureStorageDirectories } from "@/lib/storage";
import { getDownloadStatus, locateDownloadedFile } from "@/lib/slskd";
import { uploadSongFile } from "@/lib/uploadSong";

export const runtime = "nodejs";

/** Imports a completed Soulseek download into the library. Only called once the status endpoint reports "succeeded". */
export async function POST(req: NextRequest) {
  const user = await requireUser();

  const body = ((await req.json().catch(() => null)) ?? {}) as { username?: unknown; filename?: unknown; size?: unknown };
  const username = typeof body.username === "string" ? body.username : "";
  const filename = typeof body.filename === "string" ? body.filename : "";
  const size = typeof body.size === "number" ? body.size : NaN;
  if (!username || !filename || !Number.isFinite(size)) {
    return NextResponse.json({ ok: false, reason: "username, filename, and size are required" }, { status: 400 });
  }

  try {
    // Re-check against slskd rather than trusting the client's say-so that the download finished.
    const status = await getDownloadStatus(username, filename);
    if (status.status !== "succeeded") {
      return NextResponse.json({ ok: false, reason: "Download has not finished yet" }, { status: 409 });
    }

    const hostPath = await locateDownloadedFile(filename, size);
    if (!hostPath) {
      return NextResponse.json({ ok: false, reason: "Downloaded file not found on disk" }, { status: 404 });
    }

    await ensureStorageDirectories();

    const bytes = await readFile(hostPath);
    const displayName = filename.split(/[/\\]/).pop() || filename;
    const file = new NodeFile([bytes], displayName);

    const result = await uploadSongFile(file, { title: null, artistNames: null, albumName: null }, user.id);
    return NextResponse.json(result, { status: result.ok ? 200 : 422 });
  } catch (err) {
    return NextResponse.json({ ok: false, reason: (err as Error).message }, { status: 502 });
  }
}
