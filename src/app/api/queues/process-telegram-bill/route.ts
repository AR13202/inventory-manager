import { handleCallback } from "@vercel/queue";
import { getAdminDb } from "@/lib/server/firebaseAdmin";
import { markJob } from "@/lib/telegramBills";
import { extractPdfText, parseFixedSalesInvoice } from "@/lib/botBills/fixedInvoiceParser";

type JobMessage = { orgId: string; jobId: string };
export const maxDuration = 300;
const queueCallback = handleCallback(async ({ orgId, jobId }: JobMessage) => {
  const ref = getAdminDb().collection("organizations").doc(orgId).collection("telegramBillJobs").doc(jobId);
  const snapshot = await ref.get();
  if (!snapshot.exists || snapshot.data()?.status !== "queued") return;
  await markJob(orgId, jobId, "processing");
  try {
    const fileId = String(snapshot.data()?.fileId || "");
    const token = process.env.TELEGRAM_BILLS_BOT_TOKEN;
    if (!token || !fileId) throw new Error("Telegram Bills Bot is not configured.");
    const fileInfo = await fetch(`https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(fileId)}`).then(async (response) => {
      if (!response.ok) throw new Error("Telegram file lookup failed.");
      return response.json() as Promise<{ result?: { file_path?: string } }>;
    });
    if (!fileInfo.result?.file_path) throw new Error("Telegram did not return a PDF path.");
    const response = await fetch(`https://api.telegram.org/file/bot${token}/${fileInfo.result.file_path}`);
    if (!response.ok) throw new Error("Telegram PDF download failed.");
    const text = await extractPdfText(new Uint8Array(await response.arrayBuffer()));
    const draft = parseFixedSalesInvoice(text);
    await markJob(orgId, jobId, "needs_review", { parsedText: text, draft, reviewReason: draft.validation.valid ? "Approval required before creating this bill." : draft.validation.warnings });
  } catch (error) {
    await markJob(orgId, jobId, "failed", { error: error instanceof Error ? error.message : "PDF processing failed." });
    throw error;
  }
});

// Next.js validates route exports against the standard Web Request signature.
// @vercel/queue supports that signature, but its broader callback union cannot
// be exported directly from an App Router route under Next 16.
export async function POST(request: Request) {
  return queueCallback(request);
}
