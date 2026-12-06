import { NextResponse } from "next/server";
import { FieldValue } from "firebase-admin/firestore";
import { z } from "zod";
import { getAdminDb, requireBearerUser } from "@/lib/server/firebaseAdmin";
import {
  assertOrganizationMember,
  ensureTelegramJobAttachment,
  markJob,
  processTelegramBillJob,
  sendTelegramBotMessage,
  serializeBillJob,
} from "@/lib/telegramBills";

export const maxDuration = 300;

const actionSchema = z.object({
  orgId: z.string().min(1),
  action: z.enum(["attach_file", "complete", "reject", "retry"]),
  billId: z.string().optional(),
  billNumber: z.string().optional(),
});

export async function PATCH(
  request: Request,
  context: { params: Promise<{ jobId: string }> },
) {
  try {
    const user = await requireBearerUser(request);
    const { jobId } = await context.params;
    const { orgId, action, billId, billNumber } = actionSchema.parse(await request.json());

    await assertOrganizationMember(user.uid, orgId);

    const ref = getAdminDb()
      .collection("organizations")
      .doc(orgId)
      .collection("telegramBillJobs")
      .doc(jobId);

    const snapshot = await ref.get();
    if (!snapshot.exists) {
      return NextResponse.json({ error: "Telegram bill job not found." }, { status: 404 });
    }

    const jobData = snapshot.data()!;
    const chatId = Number(jobData.chatId || 0);
    const fileName = String(jobData.fileName || "invoice.pdf");

    if (action === "attach_file") {
      const job = await ensureTelegramJobAttachment(orgId, jobId);
      return NextResponse.json({ job });
    }

    if (action === "complete") {
      await markJob(orgId, jobId, "completed", {
        billId: billId || "",
        approvedBy: user.uid,
        approvedAt: FieldValue.serverTimestamp(),
      });
      await sendTelegramBotMessage(
        chatId,
        `Bill ${billNumber || fileName} was approved and added to InvPro.`,
      );
      const updated = await ref.get();
      return NextResponse.json({ job: serializeBillJob(orgId, updated) });
    }

    if (action === "reject") {
      await markJob(orgId, jobId, "rejected", {
        rejectedBy: user.uid,
        rejectedAt: FieldValue.serverTimestamp(),
      });
      await sendTelegramBotMessage(chatId, `Invoice ${fileName} was rejected in InvPro.`);
      const updated = await ref.get();
      return NextResponse.json({ job: serializeBillJob(orgId, updated) });
    }

    // action === "retry"
    await markJob(orgId, jobId, "queued", { error: FieldValue.delete() });
    try {
      await processTelegramBillJob(orgId, jobId);
    } catch {
      // processTelegramBillJob already persists status: "failed" and error message.
    }
    const updated = await ref.get();
    return NextResponse.json({ job: serializeBillJob(orgId, updated) });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to update Telegram bill job.";
    const status = message === "Authentication required." ? 401 : message.includes("access") ? 403 : 400;
    return NextResponse.json({ error: message }, { status });
  }
}
