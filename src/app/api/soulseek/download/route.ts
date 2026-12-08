import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import { requireUser } from "@/lib/auth";
import { queueSoulseekDownload } from "@/lib/slskd";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  await requireUser();

  const body = ((await req.json().catch(() => null)) ?? {}) as { username?: unknown; filename?: unknown; size?: unknown };
  const username = typeof body.username === "string" ? body.username : "";
  const filename = typeof body.filename === "string" ? body.filename : "";
  const size = typeof body.size === "number" ? body.size : NaN;
  if (!username || !filename || !Number.isFinite(size)) {
    return NextResponse.json({ ok: false, reason: "username, filename, and size are required" }, { status: 400 });
  }

  try {
    await queueSoulseekDownload(username, filename, size);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json({ ok: false, reason: (err as Error).message }, { status: 502 });
  }
}
