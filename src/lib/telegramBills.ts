import { createHash, randomBytes } from "crypto";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { getAdminDb } from "@/lib/server/firebaseAdmin";

export type TelegramBillJobStatus = "queued" | "processing" | "needs_review" | "completed" | "failed" | "duplicate" | "rejected";

export const linkTokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
export const newLinkToken = () => randomBytes(32).toString("base64url");

export async function assertOrganizationMember(uid: string, orgId: string) {
  const adminDb = getAdminDb();
  const org = await adminDb.collection("organizations").doc(orgId).get();
  if (!org.exists || !Array.isArray(org.data()?.members) || !org.data()!.members.some((member: { uid?: string }) => member.uid === uid)) {
    throw new Error("You do not have access to this organization.");
  }
  return org.data()!;
}

export async function getLinkedOrganizations(uid: string) {
  const adminDb = getAdminDb();
  const snapshot = await adminDb.collection("organizations").get();
  return snapshot.docs.filter((doc) => (doc.data().members || []).some((member: { uid?: string }) => member.uid === uid))
    .map((doc) => ({ orgId: doc.id, name: String(doc.data().name || "Organization") }));
}

export async function createBillJob(input: { chatId: number; messageId: number; uid: string; orgId: string; fileId: string; fileUniqueId: string; fileName: string; mimeType: string; fileSize: number }) {
  const adminDb = getAdminDb();
  const id = `telegram_${input.chatId}_${input.messageId}`;
  const ref = adminDb.collection("organizations").doc(input.orgId).collection("telegramBillJobs").doc(id);
  const existing = await ref.get();
  if (existing.exists) return { id, created: false };
  await ref.set({ ...input, status: "queued" satisfies TelegramBillJobStatus, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
  return { id, created: true };
}

export async function markJob(orgId: string, jobId: string, status: TelegramBillJobStatus, updates: Record<string, unknown> = {}) {
  const adminDb = getAdminDb();
  await adminDb.collection("organizations").doc(orgId).collection("telegramBillJobs").doc(jobId).update({ status, ...updates, updatedAt: FieldValue.serverTimestamp() });
}

export async function createLinkToken(uid: string, orgId: string) {
  await assertOrganizationMember(uid, orgId);
  const token = newLinkToken();
  await getAdminDb().collection("telegramLinkTokens").doc(linkTokenHash(token)).set({ uid, orgId, expiresAt: Timestamp.fromMillis(Date.now() + 10 * 60_000), createdAt: FieldValue.serverTimestamp() });
  return token;
}
