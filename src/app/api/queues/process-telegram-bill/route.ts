import { handleCallback } from "@vercel/queue";
import { processTelegramBillJob } from "@/lib/telegramBills";

type JobMessage = { orgId: string; jobId: string };
export const maxDuration = 300;
const queueCallback = handleCallback(async ({ orgId, jobId }: JobMessage) => {
  await processTelegramBillJob(orgId, jobId);
});

// Next.js validates route exports against the standard Web Request signature.
// @vercel/queue supports that signature, but its broader callback union cannot
// be exported directly from an App Router route under Next 16.
export async function POST(request: Request) {
  return queueCallback(request);
}
