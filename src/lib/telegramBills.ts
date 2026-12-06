import { createHash, randomBytes } from "crypto";
import { v2 as cloudinary } from "cloudinary";
import { FieldValue, Timestamp, type DocumentSnapshot } from "firebase-admin/firestore";
import { extractPdfText, parseFixedSalesInvoice } from "@/lib/botBills/fixedInvoiceParser";
import { getAdminDb } from "@/lib/server/firebaseAdmin";
import { telegramBillsConfig } from "@/lib/server/telegramBillsConfig";
import type { TelegramBillJobRecord, TelegramBillJobStatus } from "@/types/telegramBills";

export type { TelegramBillJobRecord, TelegramBillJobStatus };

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

export async function createLinkToken(uid: string) {
  const token = newLinkToken();
  await getAdminDb().collection("telegramLinkTokens").doc(linkTokenHash(token)).set({ uid, expiresAt: Timestamp.fromMillis(Date.now() + 10 * 60_000), createdAt: FieldValue.serverTimestamp() });
  return token;
}

function toIsoString(value: unknown): string | undefined {
  if (!value) return undefined;
  if (typeof value === "string") return value;
  if (value instanceof Timestamp) return value.toDate().toISOString();
  if (typeof (value as { toDate?: () => Date }).toDate === "function") {
    return (value as { toDate: () => Date }).toDate().toISOString();
  }
  return undefined;
}

export function serializeBillJob(orgId: string, doc: DocumentSnapshot): TelegramBillJobRecord {
  const data = doc.data() || {};
  return {
    id: doc.id,
    orgId,
    chatId: Number(data.chatId || 0),
    messageId: Number(data.messageId || 0),
    uid: String(data.uid || ""),
    fileId: String(data.fileId || ""),
    fileUniqueId: String(data.fileUniqueId || ""),
    fileName: String(data.fileName || "invoice.pdf"),
    mimeType: String(data.mimeType || "application/pdf"),
    fileSize: Number(data.fileSize || 0),
    fileHash: data.fileHash ? String(data.fileHash) : undefined,
    photoUrl: data.photoUrl ? String(data.photoUrl) : undefined,
    photoPublicId: data.photoPublicId ? String(data.photoPublicId) : undefined,
    photoResourceType: data.photoResourceType as "image" | "raw" | "video" | undefined,
    status: (data.status || "queued") as TelegramBillJobStatus,
    parsedText: data.parsedText ? String(data.parsedText) : undefined,
    draft: data.draft,
    reviewReason: data.reviewReason,
    error: data.error ? String(data.error) : undefined,
    billId: data.billId ? String(data.billId) : undefined,
    createdAt: toIsoString(data.createdAt),
    updatedAt: toIsoString(data.updatedAt),
  };
}

export async function sendTelegramBotMessage(chatId: number, text: string) {
  const token = telegramBillsConfig.botToken();
  if (!token || !chatId) return;
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text }),
    });
  } catch {
    // Best-effort notification; never fail job processing if Telegram reply fails.
  }
}

export async function downloadTelegramPdf(fileId: string): Promise<Uint8Array> {
  const token = telegramBillsConfig.botToken();
  if (!token || !fileId) throw new Error("Telegram Bills Bot is not configured.");
  const fileInfo = await fetch(`https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(fileId)}`).then(async (response) => {
    if (!response.ok) throw new Error("Telegram file lookup failed.");
    return response.json() as Promise<{ result?: { file_path?: string } }>;
  });
  if (!fileInfo.result?.file_path) throw new Error("Telegram did not return a PDF path.");
  const response = await fetch(`https://api.telegram.org/file/bot${token}/${fileInfo.result.file_path}`);
  if (!response.ok) throw new Error("Telegram PDF download failed.");
  return new Uint8Array(await response.arrayBuffer());
}

export async function uploadTelegramPdfToCloudinary(bytes: Uint8Array, fileName: string) {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
  const apiKey = process.env.CLOUDINARY_API_KEY;
  const apiSecret = process.env.CLOUDINARY_API_SECRET;
  if (!cloudName || !apiKey || !apiSecret) {
    return null;
  }

  cloudinary.config({ cloud_name: cloudName, api_key: apiKey, api_secret: apiSecret });
  const dataUri = `data:application/pdf;base64,${Buffer.from(bytes).toString("base64")}`;
  const uploadResponse = await cloudinary.uploader.upload(dataUri, {
    folder: telegramBillsConfig.cloudinaryFolder(),
    resource_type: "raw",
    type: "authenticated",
    overwrite: false,
    invalidate: true,
    use_filename: true,
    filename_override: fileName || undefined,
  });

  return {
    photoPublicId: uploadResponse.public_id,
    photoResourceType: uploadResponse.resource_type as "raw",
    photoUrl: `/api/bills/file?publicId=${encodeURIComponent(uploadResponse.public_id)}&resourceType=${encodeURIComponent(uploadResponse.resource_type)}`,
  };
}

export async function ensureTelegramJobAttachment(orgId: string, jobId: string) {
  const ref = getAdminDb().collection("organizations").doc(orgId).collection("telegramBillJobs").doc(jobId);
  const snapshot = await ref.get();
  if (!snapshot.exists) throw new Error("Telegram bill job not found.");

  const data = snapshot.data()!;
  if (data.photoPublicId && data.photoUrl) {
    return serializeBillJob(orgId, snapshot);
  }

  const fileId = String(data.fileId || "");
  if (!fileId) throw new Error("Telegram file ID is missing.");
  const bytes = await downloadTelegramPdf(fileId);
  const fileHash = createHash("sha256").update(bytes).digest("hex");
  const uploaded = await uploadTelegramPdfToCloudinary(bytes, String(data.fileName || "invoice.pdf"));
  if (!uploaded) throw new Error("Cloudinary is not configured.");

  await ref.update({
    fileHash,
    ...uploaded,
    updatedAt: FieldValue.serverTimestamp(),
  });

  const updatedSnapshot = await ref.get();
  return serializeBillJob(orgId, updatedSnapshot);
}

export async function processTelegramBillJob(orgId: string, jobId: string) {
  const adminDb = getAdminDb();
  const ref = adminDb.collection("organizations").doc(orgId).collection("telegramBillJobs").doc(jobId);
  const snapshot = await ref.get();
  if (!snapshot.exists) return;

  const currentStatus = snapshot.data()?.status;
  if (currentStatus !== "queued" && currentStatus !== "failed") return;

  const chatId = Number(snapshot.data()?.chatId || 0);
  const fileName = String(snapshot.data()?.fileName || "invoice.pdf");
  await markJob(orgId, jobId, "processing");

  try {
    const fileId = String(snapshot.data()?.fileId || "");
    const bytes = await downloadTelegramPdf(fileId);
    const fileHash = createHash("sha256").update(bytes).digest("hex");

    let attachmentFields: Record<string, unknown> = {};
    if (!snapshot.data()?.photoPublicId) {
      const uploaded = await uploadTelegramPdfToCloudinary(bytes, fileName);
      if (uploaded) {
        attachmentFields = uploaded;
      }
    }

    const orgDoc = await adminDb.collection("organizations").doc(orgId).get();
    const orgData = orgDoc.data() || {};
    const text = await extractPdfText(bytes);
    const draft = parseFixedSalesInvoice(text, {
      name: String(orgData.name || ""),
      gst: String(orgData.gst || ""),
    });

    const existingDuplicate = await adminDb
      .collection("organizations")
      .doc(orgId)
      .collection("bills")
      .where("fileHash", "==", fileHash)
      .limit(1)
      .get();

    const warnings = [...draft.validation.warnings];
    if (!existingDuplicate.empty) {
      warnings.push("A bill with this exact PDF file already exists in this organization.");
    }

    const reviewReason =
      warnings.length > 0
        ? warnings
        : "Approval required before creating this bill.";

    await markJob(orgId, jobId, "needs_review", {
      parsedText: text,
      draft,
      fileHash,
      ...attachmentFields,
      reviewReason,
      error: FieldValue.delete(),
    });

    await sendTelegramBotMessage(
      chatId,
      warnings.length === 0
        ? `Invoice ${draft.billNumber || fileName} is ready. Open InvPro -> Bills to review and approve it.`
        : `Invoice ${fileName} was received and needs manual review in InvPro -> Bills.`
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "PDF processing failed.";
    await markJob(orgId, jobId, "failed", { error: message });
    await sendTelegramBotMessage(chatId, `Could not process ${fileName}: ${message}`);
    throw error;
  }
}
