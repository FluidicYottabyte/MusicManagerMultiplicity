import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import { requireUser } from "@/lib/auth";
import { getDownloadStatus } from "@/lib/slskd";

export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  await requireUser();

  const username = req.nextUrl.searchParams.get("username") ?? "";
  const filename = req.nextUrl.searchParams.get("filename") ?? "";
  if (!username || !filename) {
    return NextResponse.json({ ok: false, reason: "username and filename are required" }, { status: 400 });
  }

  try {
    const status = await getDownloadStatus(username, filename);
    return NextResponse.json({ ok: true, ...status });
  } catch (err) {
    return NextResponse.json({ ok: false, reason: (err as Error).message }, { status: 502 });
  }
}
