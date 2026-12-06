const boolean = (value: string | undefined) => value === "true";

export const telegramBillsConfig = {
  enabled: () => boolean(process.env.TELEGRAM_BILL_INGESTION_ENABLED),
  botToken: () => process.env.TELEGRAM_BILLS_BOT_TOKEN || "",
  botUsername: () => process.env.TELEGRAM_BILLS_BOT_USERNAME || "",
  webhookSecret: () => process.env.TELEGRAM_BILLS_WEBHOOK_SECRET || "",
  maxPdfBytes: () => Number(process.env.TELEGRAM_MAX_PDF_BYTES || 20 * 1024 * 1024),
  dailyJobLimit: () => Number(process.env.TELEGRAM_DAILY_JOB_LIMIT || 100),
  jobConcurrency: () => Number(process.env.TELEGRAM_JOB_CONCURRENCY || 1),
  cloudinaryFolder: () => process.env.CLOUDINARY_TELEGRAM_BILLS_FOLDER || "inventory_telegram_bills",
};

export const documentAiConfig = {
  projectId: () => process.env.DOCUMENT_AI_PROJECT_ID || "",
  location: () => process.env.DOCUMENT_AI_LOCATION || "",
  processorId: () => process.env.DOCUMENT_AI_PROCESSOR_ID || "",
  clientEmail: () => process.env.DOCUMENT_AI_CLIENT_EMAIL || "",
  privateKey: () => (process.env.DOCUMENT_AI_PRIVATE_KEY || "").replace(/\\n/g, "\n"),
};
