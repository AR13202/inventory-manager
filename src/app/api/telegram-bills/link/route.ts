import { NextResponse } from "next/server";
import { createLinkToken } from "@/lib/telegramBills";
import { requireBearerUser } from "@/lib/server/firebaseAdmin";
import { telegramBillsConfig } from "@/lib/server/telegramBillsConfig";

export async function POST(request: Request) {
  try {
    const user = await requireBearerUser(request);
    const token = await createLinkToken(user.uid);
    const username = telegramBillsConfig.botUsername();
    if (!username) throw new Error("Telegram Bills Bot is not configured.");
    return NextResponse.json({ url: `https://t.me/${username}?start=link_${token}`, expiresInSeconds: 600 });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Unable to create Telegram link." }, { status: 400 });
  }
}
