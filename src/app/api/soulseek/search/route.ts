import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import { requireUser } from "@/lib/auth";
import { searchSoulseek } from "@/lib/slskd";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  await requireUser();

  const body = ((await req.json().catch(() => null)) ?? {}) as { query?: unknown };
  const query = typeof body.query === "string" ? body.query.trim() : "";
  if (!query) {
    return NextResponse.json({ ok: false, reason: "Search query is required" }, { status: 400 });
  }

  try {
    const tracks = await searchSoulseek(query);
    return NextResponse.json({ ok: true, tracks });
  } catch (err) {
    return NextResponse.json({ ok: false, reason: (err as Error).message }, { status: 502 });
  }
}
