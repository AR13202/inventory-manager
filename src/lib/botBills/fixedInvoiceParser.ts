export type ParsedInvoiceItem = { name: string; hsn: string; quantity: number; unit: string; price: number; amount: number };
export type ParsedSalesInvoice = {
  billNumber: string; date: string; vendorName: string; vendorGst: string; vendorAddress: string;
  products: ParsedInvoiceItem[]; grossAmount: number; taxAmount: number; roundOff: number; amount: number;
  billType: "Sale"; validation: { valid: boolean; warnings: string[] };
};

const amount = (value: string) => Number(value.replace(/[,\s]/g, "")) || 0;
const date = (value: string) => {
  const match = value.match(/(\d{2})-(\d{2})-(\d{4})/);
  return match ? `${match[3]}-${match[2]}-${match[1]}` : "";
};

export async function extractPdfText(bytes: Uint8Array) {
  const pdfjsWorker = await import("pdfjs-dist/legacy/build/pdf.worker.mjs");
  const pdfjsGlobal = globalThis as typeof globalThis & { pdfjsWorker?: { WorkerMessageHandler?: unknown } };
  if (!pdfjsGlobal.pdfjsWorker?.WorkerMessageHandler) {
    pdfjsGlobal.pdfjsWorker = pdfjsWorker;
  }
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const document = await pdfjs.getDocument({ data: bytes, useWorkerFetch: false, isEvalSupported: false }).promise;
  const pages: string[] = [];
  for (let pageNo = 1; pageNo <= document.numPages; pageNo += 1) {
    const content = await (await document.getPage(pageNo)).getTextContent();
    pages.push(content.items.map((item: { str?: string }) => item.str || "").join(" ").replace(/\s+/g, " "));
  }
  return pages.join("\n");
}

export function parseFixedSalesInvoice(text: string): ParsedSalesInvoice {
  const compact = text.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  const invoiceNo = compact.match(/Invoice No\.?(?:\s*:\s*|\s+)([^\s]+(?:\/[^\s]+)*)/i)?.[1] || "";
  const invoiceDate = date(compact.match(/Dated\s*:\s*(\d{2}-\d{2}-\d{4})/i)?.[1] || "");
  const billed = compact.match(/Billed to\s*:\s*(.+?)\s+Shipped to\s*:/i)?.[1] || "";
  const billedParts = billed.split(/GSTIN\s*\/\s*UIN\s*:/i);
  const vendorGst = billedParts[1]?.match(/[0-9A-Z]{15}/)?.[0] || "";
  const vendorLines = billedParts[0].trim().split(/\s{2,}|,/).map((part) => part.trim()).filter(Boolean);
  const vendorName = vendorLines[0] || "";
  const vendorAddress = vendorLines.slice(1).join(", ");
  const grossAmount = amount(compact.match(/(?:Amount\s*\(\s*`\s*\)\s*)?(\d[\d,]*\.\d{2})\s+Add\s*:\s*(?:IGST|CGST|SGST)/i)?.[1] || "0");
  const taxAmount = amount(compact.match(/Add\s*:\s*(?:IGST|CGST|SGST).*?(\d[\d,]*\.\d{2})\s+(?:Add\s*:\s*Rounded Off|Grand Total|Tax Rate)/i)?.[1] || "0");
  const roundOff = amount(compact.match(/Rounded Off\s*\([^)]*\)\s*(\d[\d,]*\.\d{2})/i)?.[1] || "0");
  const total = amount(compact.match(/Grand Total.*?`\s*(\d[\d,]*\.\d{2})/i)?.[1] || "0");
  const products: ParsedInvoiceItem[] = [];
  const itemPattern = /(?:^|\s)(\d{1,3})\.\s+(.+?)\s+(\d{4,10})\s+(\d+(?:\.\d+)?)\s+([A-Za-z.]+)\s+(\d[\d,]*\.\d{2})\s+(\d[\d,]*\.\d{2})(?=\s+(?:\d{1,3}\.|Add\s*:|Tax Rate|Grand Total))/g;
  for (const match of compact.matchAll(itemPattern)) {
    products.push({ name: match[2].trim(), hsn: match[3], quantity: amount(match[4]), unit: match[5], price: amount(match[6]), amount: amount(match[7]) });
  }
  const warnings: string[] = [];
  if (!invoiceNo) warnings.push("Invoice number was not found.");
  if (!invoiceDate) warnings.push("Invoice date was not found.");
  if (!vendorName) warnings.push("Billed-to company was not found.");
  if (!products.length) warnings.push("No invoice items were parsed.");
  const itemTotal = products.reduce((sum, item) => sum + item.amount, 0);
  if (products.length && Math.abs(itemTotal - grossAmount) > 0.02) warnings.push("Item total does not match taxable amount.");
  if (total && Math.abs(grossAmount + taxAmount + roundOff - total) > 0.02) warnings.push("Taxable amount, tax and total do not reconcile.");
  return { billNumber: invoiceNo, date: invoiceDate, vendorName, vendorGst, vendorAddress, products, grossAmount, taxAmount, roundOff, amount: total, billType: "Sale", validation: { valid: warnings.length === 0, warnings } };
}
