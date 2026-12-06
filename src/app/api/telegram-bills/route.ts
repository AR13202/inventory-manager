import { NextRequest, NextResponse } from "next/server";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { send } from "@vercel/queue";
import { getAdminDb } from "@/lib/server/firebaseAdmin";
import { createBillJob, getLinkedOrganizations, linkTokenHash } from "@/lib/telegramBills";
import { telegramBillsConfig } from "@/lib/server/telegramBillsConfig";

type Update = { message?: { message_id: number; chat: { id: number }; text?: string; document?: { file_id: string; file_unique_id: string; file_name?: string; mime_type?: string; file_size?: number } }; callback_query?: { id: string; from: { id: number }; message?: { chat: { id: number } }; data?: string } };
const api = () => `https://api.telegram.org/bot${telegramBillsConfig.botToken()}`;
async function reply(chatId: number, text: string, keyboard?: object) { await fetch(`${api()}/sendMessage`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id: chatId, text, reply_markup: keyboard }) }); }

async function chooseOrg(chatId: number, uid: string) {
  const orgs = await getLinkedOrganizations(uid);
  if (!orgs.length) return reply(chatId, "No organizations are available for this account.");
  await reply(chatId, "Choose the organization for your next PDFs:", { inline_keyboard: orgs.slice(0, 80).map((org) => [{ text: org.name.slice(0, 60), callback_data: `org:${org.orgId}` }]) });
}

export async function POST(request: NextRequest) {
  if (telegramBillsConfig.webhookSecret() && request.headers.get("x-telegram-bot-api-secret-token") !== telegramBillsConfig.webhookSecret()) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!telegramBillsConfig.enabled()) return NextResponse.json({ ok: true });
  const update = await request.json() as Update;
  const message = update.message;
  if (message?.text?.startsWith("/start link_")) {
    const token = message.text.slice("/start link_".length).trim();
    const adminDb = getAdminDb();
    const ref = adminDb.collection("telegramLinkTokens").doc(linkTokenHash(token));
    const snap = await ref.get();
    if (!snap.exists || snap.data()?.usedAt || (snap.data()?.expiresAt as Timestamp).toMillis() < Date.now()) { await reply(message.chat.id, "This linking request is invalid or expired. Create a new link from InvPro."); return NextResponse.json({ ok: true }); }
    const data = snap.data()!;
    await adminDb.collection("telegramBillsLinks").doc(String(message.chat.id)).set({ uid: data.uid, selectedOrgId: null, linkedAt: FieldValue.serverTimestamp(), status: "active" }, { merge: true });
    await ref.update({ usedAt: FieldValue.serverTimestamp() });
    await reply(message.chat.id, "Account linked successfully. Choose the organization for your next invoices.");
    await chooseOrg(message.chat.id, data.uid);
    return NextResponse.json({ ok: true });
  }
  const chatId = message?.chat.id || update.callback_query?.message?.chat.id;
  if (!chatId) return NextResponse.json({ ok: true });
  const link = await getAdminDb().collection("telegramBillsLinks").doc(String(chatId)).get();
  if (!link.exists || link.data()?.status !== "active") { await reply(chatId, "Link your InvPro account first from the organization page."); return NextResponse.json({ ok: true }); }
  const linkData = link.data()!;
  if (message?.text === "/org") { await chooseOrg(chatId, linkData.uid); return NextResponse.json({ ok: true }); }
  if (update.callback_query?.data?.startsWith("org:")) {
    await fetch(`${api()}/answerCallbackQuery`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ callback_query_id: update.callback_query.id }) });
    const orgId = update.callback_query.data.slice(4);
    const allowed = (await getLinkedOrganizations(linkData.uid)).some((org) => org.orgId === orgId);
    if (!allowed) await reply(chatId, "You no longer have access to that organization.");
    else { await link.ref.update({ selectedOrgId: orgId, updatedAt: FieldValue.serverTimestamp() }); await reply(chatId, "Organization selected. You can now send PDF invoices."); }
    return NextResponse.json({ ok: true });
  }
  if (!message?.document) return NextResponse.json({ ok: true });
  if (!linkData.selectedOrgId) { await reply(chatId, "Choose an organization first using /org, then send your PDF."); return NextResponse.json({ ok: true }); }
  const document = message.document;
  const maxBytes = telegramBillsConfig.maxPdfBytes();
  if (document.mime_type !== "application/pdf" || !document.file_name?.toLowerCase().endsWith(".pdf")) { await reply(chatId, "Please send a PDF invoice document."); return NextResponse.json({ ok: true }); }
  if ((document.file_size || 0) > maxBytes) { await reply(chatId, "That PDF is too large. The maximum accepted size is 20 MB."); return NextResponse.json({ ok: true }); }
  const job = await createBillJob({ chatId, messageId: message.message_id, uid: linkData.uid, orgId: linkData.selectedOrgId, fileId: document.file_id, fileUniqueId: document.file_unique_id, fileName: document.file_name, mimeType: document.mime_type, fileSize: document.file_size || 0 });
  if (job.created) await send("telegram-bill-jobs", { orgId: linkData.selectedOrgId, jobId: job.id });
  await reply(chatId, job.created ? "Invoice received and queued for processing." : "This invoice has already been received.");
  return NextResponse.json({ ok: true });
}
