import { NextResponse } from "next/server";
import { getAdminDb, requireBearerUser } from "@/lib/server/firebaseAdmin";
import { assertOrganizationMember, serializeBillJob } from "@/lib/telegramBills";

const PENDING_STATUSES = new Set(["queued", "processing", "needs_review", "failed"]);

export async function GET(request: Request) {
  try {
    const user = await requireBearerUser(request);
    const { searchParams } = new URL(request.url);
    const orgId = searchParams.get("orgId")?.trim() || "";
    if (!orgId) {
      return NextResponse.json({ error: "Organization ID is required." }, { status: 400 });
    }

    await assertOrganizationMember(user.uid, orgId);

    const snapshot = await getAdminDb()
      .collection("organizations")
      .doc(orgId)
      .collection("telegramBillJobs")
      .limit(100)
      .get();

    const jobs = snapshot.docs
      .map((doc) => serializeBillJob(orgId, doc))
      .filter((job) => PENDING_STATUSES.has(job.status))
      .sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));

    return NextResponse.json({ jobs });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to load Telegram bill jobs.";
    const status = message === "Authentication required." ? 401 : message.includes("access") ? 403 : 400;
    return NextResponse.json({ error: message }, { status });
  }
}
