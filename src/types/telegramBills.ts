import type { ParsedSalesInvoice } from "@/lib/botBills/fixedInvoiceParser";

export type TelegramBillJobStatus =
  | "queued"
  | "processing"
  | "needs_review"
  | "completed"
  | "failed"
  | "duplicate"
  | "rejected";

export interface TelegramBillJobRecord {
  id: string;
  orgId: string;
  chatId: number;
  messageId: number;
  uid: string;
  fileId: string;
  fileUniqueId: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  fileHash?: string;
  photoUrl?: string;
  photoPublicId?: string;
  photoResourceType?: "image" | "raw" | "video";
  status: TelegramBillJobStatus;
  parsedText?: string;
  draft?: ParsedSalesInvoice;
  reviewReason?: string | string[];
  error?: string;
  billId?: string;
  createdAt?: string;
  updatedAt?: string;
}
