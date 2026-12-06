export type CompanyDetails = {
  name: string;
  gst: string;
  address: string;
  phoneNumbers: string;
};

export type TaxDetail = {
  taxType: string;
  taxPercentage: number;
  taxAmount: number;
};

export type ParsedInvoiceItem = {
  name: string;
  hsn: string;
  quantity: number;
  unit: string;
  price: number;
  amount: number;
  category?: string;
};

export type ParsedSalesInvoice = {
  billNumber: string;
  date: string;
  vendorName: string;
  vendorGst: string;
  vendorAddress: string;
  vendorPhone?: string;
  products: ParsedInvoiceItem[];
  taxDetails?: TaxDetail[];
  grossAmount: number;
  taxAmount: number;
  freightAndForwardingCharges?: number;
  roundOff: number;
  amount: number;
  billType: "Purchase" | "Sale";
  parentCompanyDetails?: CompanyDetails;
  customerCompanyDetails?: CompanyDetails;
  modelUsed?: string;
  validation: { valid: boolean; warnings: string[] };
};

export type OrgInvoiceContext = {
  name?: string;
  gst?: string;
};

export type PdfTextItem = {
  str?: string;
  hasEOL?: boolean;
  width?: number;
  transform?: number[];
};

const GSTIN_REGEX = /\b\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b/;
const GSTIN_GLOBAL_REGEX = /\b\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b/g;
const MONTHS: Record<string, string> = {
  jan: "01", january: "01",
  feb: "02", february: "02",
  mar: "03", march: "03",
  apr: "04", april: "04",
  may: "05",
  jun: "06", june: "06",
  jul: "07", july: "07",
  aug: "08", august: "08",
  sep: "09", sept: "09", september: "09",
  oct: "10", october: "10",
  nov: "11", november: "11",
  dec: "12", december: "12",
};

const parseAmount = (value: string) => {
  const cleaned = String(value || "").replace(/[₹`,\s]/g, "").replace(/^Rs\.?/i, "");
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : 0;
};

const normalizeMatchText = (value?: string) => String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const normalizeGst = (value?: string) => String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "");

function parseDateString(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";

  const iso = trimmed.match(/\b(\d{4})[-/](\d{1,2})[-/](\d{1,2})\b/);
  if (iso) {
    return `${iso[1]}-${iso[2].padStart(2, "0")}-${iso[3].padStart(2, "0")}`;
  }

  const dmy = trimmed.match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})\b/);
  if (dmy) {
    const year = dmy[3].length === 2 ? `20${dmy[3]}` : dmy[3];
    const month = Number(dmy[2]);
    const day = Number(dmy[1]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    }
  }

  const named = trimmed.match(/\b(\d{1,2})[-\s]([A-Za-z]{3,9})[-\s,](\d{2,4})\b/);
  if (named) {
    const month = MONTHS[named[2].toLowerCase()];
    if (month) {
      const year = named[3].length === 2 ? `20${named[3]}` : named[3];
      return `${year}-${month}-${named[1].padStart(2, "0")}`;
    }
  }

  return "";
}

function extractPhone(text: string): string {
  const labeled = text.match(/(?:Ph(?:one)?|Mob(?:ile)?|Party\s*Mobile\s*No|Tel|Contact|Call)\s*(?:No\.?)?\s*[:.-]?\s*([+\d][\d\s()/-]{7,18}\d)/i);
  if (labeled) return labeled[1].replace(/\s+/g, " ").trim();
  const mobile = text.match(/(?:\+91[\s-]?)?[6-9]\d{9}\b/);
  return mobile ? mobile[0].trim() : "";
}

function extractGst(text: string): string {
  const strict = text.match(GSTIN_REGEX);
  if (strict) return strict[0];
  const nearLabel = text.match(/GST(?:IN)?(?:\s*\/\s*UIN)?\s*(?:No\.?)?\s*[:.-]?\s*([0-9A-Z]{15})\b/i);
  return nearLabel ? nearLabel[1].toUpperCase() : "";
}

export function reconstructPageLines(rawItems: PdfTextItem[]): string[] {
  const rows: Array<{ y: number; items: Array<{ x: number; endX: number; str: string }> }> = [];

  for (const item of rawItems) {
    const str = (item.str || "").replace(/\u00a0/g, " ");
    const x = Array.isArray(item.transform) ? Number(item.transform[4] || 0) : 0;
    const y = Array.isArray(item.transform) ? Number(item.transform[5] || 0) : 0;
    const width = Number(item.width || str.length * 4);

    if (!str.trim()) continue;

    let row = rows.find((entry) => Math.abs(entry.y - y) <= 2.5);
    if (!row) {
      row = { y, items: [] };
      rows.push(row);
    }
    row.items.push({ x, endX: x + width, str: str.trim() });
  }

  rows.sort((a, b) => b.y - a.y);

  return rows
    .map((row) => {
      row.items.sort((a, b) => a.x - b.x);
      let line = "";
      let prevEndX: number | null = null;
      let prevStr = "";

      for (const piece of row.items) {
        if (prevEndX !== null) {
          const gap = piece.x - prevEndX;
          if (piece.str === ":") {
            line += " :";
            prevEndX = piece.endX;
            prevStr = piece.str;
            continue;
          }
          // Keep "Label : Value" in the same column when value immediately follows ":".
          if (prevStr === ":") {
            line += gap > 45 ? "\t" : " ";
          } else {
            line += gap > 14 ? "\t" : " ";
          }
        }
        line += piece.str;
        prevEndX = piece.endX;
        prevStr = piece.str;
      }
      return line.replace(/ {2,}/g, " ").trim();
    })
    .filter(Boolean);
}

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
    const lines = reconstructPageLines(content.items as PdfTextItem[]);
    const pageText = lines.join("\n");
    pages.push(document.numPages > 1 ? `=== INVOICE PAGE ${pageNo} OF ${document.numPages} ===\n${pageText}` : pageText);
  }

  return pages.join("\n\n").trim();
}

function splitIntoPages(text: string): string[][] {
  const rawLines = text.replace(/\u00a0/g, " ").split(/\r?\n/);
  const pages: string[][] = [];
  let current: string[] = [];

  for (const raw of rawLines) {
    const line = raw.trim();
    if (!line) continue;
    if (/^===\s*INVOICE PAGE \d+ OF \d+\s*===$/i.test(line)) {
      if (current.length > 0) pages.push(current);
      current = [];
      continue;
    }
    current.push(line);
  }
  if (current.length > 0) pages.push(current);
  return pages.length > 0 ? pages : [[]];
}

function cleanPartyLines(rawLines: string[]): CompanyDetails {
  let gst = "";
  let phoneNumbers = "";
  const cleaned: string[] = [];

  for (const raw of rawLines) {
    const line = raw
      .replace(/^(?:Billed\s*to|Bill\s*to|Buyer(?:\s*\(Bill\s*to\))?|Customer(?:\s*Details|\s*Name)?|Party(?:\s*Details|\s*Name)?|M\/s\.?)\s*[:.-]?\s*/i, "")
      .replace(/^(?:Supplier|Consignor|From|To)\s*[:.-]\s*/i, "")
      .trim();
    if (!line) continue;

    if (!gst) {
      const foundGst = extractGst(line);
      if (foundGst) gst = foundGst;
    }
    if (!phoneNumbers) {
      const foundPhone = extractPhone(line);
      if (foundPhone) phoneNumbers = foundPhone;
    }

    if (/^(?:Party\s*Mobile\s*No|Mobile\s*No|GST(?:IN)?(?:\s*\/\s*UIN)?|State\s*Name|State\s*Code|Place\s*of\s*Supply|PAN|CIN|E-?Mail|Email|Website|Ph(?:one)?|Mob(?:ile)?|Tel|Contact)\b/i.test(line)) {
      continue;
    }

    const withoutInlineMeta = line
      .replace(/GST(?:IN)?(?:\s*\/\s*UIN)?\s*(?:No\.?)?\s*[:.-]?\s*[0-9A-Z]{15}/gi, "")
      .replace(/(?:Party\s*Mobile\s*No|Ph(?:one)?|Mob(?:ile)?|Tel|Contact)\s*(?:No\.?)?\s*[:.-]?\s*[+\d][\d\s()/-]{6,18}\d/gi, "")
      .replace(/\b(?:e-?mail|email)\s*[:.-]?\s*\S+@\S+/gi, "")
      .replace(/[,;:\s]+$/g, "")
      .trim();

    if (withoutInlineMeta) cleaned.push(withoutInlineMeta);
  }

  return {
    name: cleaned[0] || "",
    gst,
    address: cleaned.slice(1).join(", "),
    phoneNumbers,
  };
}

function isTableHeaderLine(line: string) {
  return (
    /(?:Description|Particulars|Item\s*Name|Product|Goods|S\.?\s*N\.?|Sl\.?\s*No|Sr\.?\s*No)/i.test(line) &&
    /(?:Qty|Quantity|Rate|Price|Amount|HSN)/i.test(line)
  );
}

function extractPartyBlocks(pageLines: string[]) {
  const stopBuyerRegex = /^(?:Shipped\s*to|Ship\s*to|Consignee|Delivery\s*Address|S\.?\s*N\.?|Sl\.?(?:\s*No)?|Sr\.?(?:\s*No)?|S\.?\s*No|Description|Particulars|Item\s*Name|Items|HSN|Qty|Terms\s*&?\s*Conditions|Bank\s*Details|Invoice\s*No|Bill\s*No)\b/i;
  const buyerStartRegex = /^(?:Billed\s*to|Bill\s*to|Buyer(?:\s*\(Bill\s*to\))?|Customer(?:\s*Details|\s*Name)?|Party(?:\s*Details|\s*Name)?|To\s*:)/i;
  const sellerHeaderNoise = /^(?:TAX\s*INVOICE|RETAIL\s*INVOICE|PROFORMA\s*INVOICE|INVOICE|BILL\s*OF\s*SUPPLY|CREDIT\s*NOTE|DEBIT\s*NOTE|ORIGINAL(?:\s*COPY)?|DUPLICATE(?:\s*COPY)?|TRIPLICATE(?:\s*COPY)?)$/i;

  const sellerLines: string[] = [];
  let buyerLines: string[] = [];
  let inBuyer = false;
  let buyerColIndex = 0;
  let sawBuyerGst = false;

  for (let i = 0; i < pageLines.length; i += 1) {
    const line = pageLines[i];
    const segments = line.split("\t").map((s) => s.trim()).filter(Boolean);

    if (!inBuyer) {
      if (isTableHeaderLine(line)) break;
      const matchedCol = segments.findIndex((seg) => buyerStartRegex.test(seg));
      if (matchedCol !== -1) {
        inBuyer = true;
        buyerColIndex = matchedCol;
        const firstSeg = segments[matchedCol];
        const afterShipSplit = firstSeg.split(/\bShipped\s*to\s*:/i)[0].trim();
        if (afterShipSplit && !/^Billed\s*to\s*:?$/i.test(afterShipSplit)) {
          buyerLines.push(afterShipSplit);
        }
        continue;
      }

      if (i < 16 && !stopBuyerRegex.test(segments[0] || "")) {
        const leftSeg = segments[0] || "";
        if (
          leftSeg &&
          !sellerHeaderNoise.test(leftSeg) &&
          !/^(?:Invoice\s*No|Bill\s*No|Dated|Date|Place\s*of\s*Supply|Reverse\s*Charge|GR\/RR|Transport|Vehicle\s*No|Station|E-Way|P\.?O\.?|PAYMENT\s*TERMS|Challan)/i.test(leftSeg)
        ) {
          // If the first segment is a centered header like "ALLIANCE ENGINEERING COMPANY" followed by Address, GSTIN, Tel
          const cleanedTop = leftSeg.replace(/^Original\s*Copy\s*/i, "").trim();
          if (cleanedTop && !sellerHeaderNoise.test(cleanedTop)) {
            sellerLines.push(cleanedTop);
          }
        }
      }
      continue;
    }

    const targetSeg = segments[buyerColIndex] ?? segments[0] ?? "";
    if (!targetSeg || isTableHeaderLine(line) || stopBuyerRegex.test(targetSeg) || buyerLines.length >= 8) {
      break;
    }

    const cleanedSeg = targetSeg.split(/\bShipped\s*to\s*:/i)[0].trim();
    if (cleanedSeg) {
      buyerLines.push(cleanedSeg);
      if (extractGst(cleanedSeg)) sawBuyerGst = true;
      if (sawBuyerGst && buyerLines.length >= 2) {
        const nextLine = pageLines[i + 1] || "";
        const nextSeg = nextLine.split("\t")[buyerColIndex]?.trim() || "";
        if (isTableHeaderLine(nextLine) || !extractPhone(nextSeg)) break;
      }
    }
  }

  if (buyerLines.length === 0) {
    const joined = pageLines.join(" ");
    const billed = joined.match(/Billed\s*to\s*:\s*(.+?)\s+(?:Shipped\s*to|Consignee|S\.?\s*N\.?|Sl\.?\s*No|Sr\.?\s*No|Description)\s*:?/i)?.[1];
    if (billed) {
      buyerLines = billed.split(/,\s*(?=[A-Za-z])|(?=GSTIN)/i).map((s) => s.trim()).filter(Boolean);
    }
  }

  const parentCompanyDetails = cleanPartyLines(sellerLines);
  const customerCompanyDetails = cleanPartyLines(buyerLines);

  if (!parentCompanyDetails.gst) {
    const allGsts = Array.from(new Set(pageLines.slice(0, 30).join(" ").match(GSTIN_GLOBAL_REGEX) || []));
    const nonBuyerGst = allGsts.find((g) => g !== customerCompanyDetails.gst);
    if (nonBuyerGst) parentCompanyDetails.gst = nonBuyerGst;
  }

  return { parentCompanyDetails, customerCompanyDetails };
}

function extractBillNumber(lines: string[]): string {
  const labelPattern = /(?:Tax\s+)?(?:Invoice|Bill|Inv\.?|Voucher)\s*(?:No\.?|Number|#)\s*[:.-]?\s*/i;
  for (let i = 0; i < Math.min(lines.length, 35); i += 1) {
    const segments = lines[i].split("\t").map((s) => s.trim()).filter(Boolean);
    for (let s = 0; s < segments.length; s += 1) {
      const seg = segments[s];
      const match = seg.match(new RegExp(`${labelPattern.source}([A-Za-z0-9][A-Za-z0-9/_-]{1,35})`, "i"));
      if (match) {
        const candidate = match[1].trim();
        if (!/^(?:Date|Dated|Page|Original|Duplicate|Vehicle)$/i.test(candidate)) {
          return candidate;
        }
      }
      if (labelPattern.test(seg)) {
        for (let k = s + 1; k < Math.min(segments.length, s + 3); k += 1) {
          if (segments[k] === ":") continue;
          const nextSeg = segments[k].match(/^([A-Za-z0-9][A-Za-z0-9/_-]{1,35})/)?.[1];
          if (nextSeg && !/^(?:Date|Dated|Page|Vehicle)$/i.test(nextSeg)) return nextSeg;
          break;
        }
      }
    }
  }
  return "";
}

function extractBillDate(lines: string[]): string {
  const labelRegex = /(?:Dated|Invoice\s*Date|Bill\s*Date|Inv\.?\s*Date|Date)\s*[:.-]?\s*(.*)$/i;
  for (let i = 0; i < Math.min(lines.length, 35); i += 1) {
    const segments = lines[i].split("\t").map((s) => s.trim()).filter(Boolean);
    for (let s = 0; s < segments.length; s += 1) {
      const seg = segments[s];
      const match = seg.match(labelRegex);
      if (match) {
        const parsed = parseDateString(match[1]);
        if (parsed) return parsed;
        for (let k = s + 1; k < Math.min(segments.length, s + 3); k += 1) {
          if (segments[k] === ":") continue;
          const nextParsed = parseDateString(segments[k]);
          if (nextParsed) return nextParsed;
          break;
        }
      }
    }
  }
  for (let i = 0; i < Math.min(lines.length, 25); i += 1) {
    const parsed = parseDateString(lines[i]);
    if (parsed) return parsed;
  }
  return "";
}

function parsePageTableItems(pageLines: string[]): ParsedInvoiceItem[] {
  const headerIndex = pageLines.findIndex(isTableHeaderLine);
  const stopTableRegex = /^(?:Sub\s*Total|Taxable\s*(?:Amount|Value)|Add\s*:|Less\s*:|CGST|SGST|IGST|UTGST|Rounded\s*Off|Round\s*Off|Grand\s*Total|Total\s*(?:Amount|Invoice|Value)|Amount\s*Chargeable|Tax\s*Rate(?:\s|$)|HSN\s*(?:\/\s*SAC)?\s*Summary|Bank\s*Details|Terms\s*&?\s*Conditions|Declaration|E\.\s*&\s*O\.E|Receiver'?s?\s*Signature|Payment\s*QR|For\s+[A-Z]|Authorised\s*Signatory|Carried\s*(?:Forward|Over)|C\/[FO]|Continued\s*(?:on|to)|Page\s+\d+\s+of\s+\d+|Rupees\s+)/i;

  let startIndex = headerIndex !== -1 ? headerIndex + 1 : 0;
  // Busy invoices wrap "HSN/SAC Code" onto a second header line containing just "Code"
  if (headerIndex !== -1 && /^Code$/i.test((pageLines[startIndex] || "").replace(/\t+/g, " ").trim())) {
    startIndex += 1;
  }

  let endIndex = pageLines.length;
  for (let i = startIndex; i < pageLines.length; i += 1) {
    const flat = pageLines[i].replace(/\t+/g, " ").trim();
    const firstSeg = pageLines[i].split("\t")[0]?.trim() || "";
    if (stopTableRegex.test(firstSeg) || stopTableRegex.test(flat)) {
      endIndex = i;
      break;
    }
  }

  const items: ParsedInvoiceItem[] = [];
  const candidateLines = pageLines.slice(startIndex, endIndex);

  for (const line of candidateLines) {
    const flatLine = line.replace(/\t+/g, " ").trim();
    if (/^(?:Total\b|Code$|Brought\s*(?:Forward|Over)|B\/[FO])/i.test(flatLine)) continue;
    // Skip standalone subtotal number line right above "Add : IGST/CGST/SGST"
    if (/^\d[\d,]*\.\d{2}$/.test(flatLine)) continue;

    const segments = line.split("\t").map((s) => s.trim()).filter(Boolean);
    const joined = segments.join(" ");

    if (segments.length >= 3) {
      const numericSegs: Array<{ index: number; value: number }> = [];
      segments.forEach((seg, idx) => {
        if (/^\d[\d,]*(?:\.\d{1,4})?$/.test(seg)) {
          numericSegs.push({ index: idx, value: parseAmount(seg) });
        }
      });

      const lastSeg = segments[segments.length - 1];
      if (/^\d[\d,]*\.\d{2}$/.test(lastSeg) && numericSegs.length >= 2) {
        const lineAmount = parseAmount(lastSeg);
        let hsn = "";
        const nameStart = /^\d{1,3}\.?$/.test(segments[0]) ? 1 : 0;
        const nameParts: string[] = [];
        let quantity = 0;
        let unit = "";
        let price = 0;

        for (let s = nameStart; s < segments.length - 1; s += 1) {
          const seg = segments[s];
          if (!hsn && /^\d{4,8}$/.test(seg) && s > nameStart) {
            hsn = seg;
            continue;
          }
          const qtyUnitMatch = seg.match(/^(\d+(?:\.\d+)?)\s+([A-Za-z.]{1,10})$/);
          if (!quantity && qtyUnitMatch && s > nameStart) {
            quantity = parseAmount(qtyUnitMatch[1]);
            unit = qtyUnitMatch[2];
            continue;
          }
          if (!quantity && /^\d+(?:\.\d{1,3})?$/.test(seg) && s > nameStart) {
            quantity = parseAmount(seg);
            const nextSeg = segments[s + 1];
            if (nextSeg && /^[A-Za-z.]{1,10}$/.test(nextSeg) && s + 1 < segments.length - 1) {
              unit = nextSeg;
              s += 1;
            }
            continue;
          }
          if (!unit && quantity && /^[A-Za-z.]{1,10}$/.test(seg)) {
            unit = seg;
            continue;
          }
          if (/^\d[\d,]*(?:\.\d{1,4})?$/.test(seg) && quantity > 0) {
            const candidatePrice = parseAmount(seg);
            if (!price || Math.abs(candidatePrice * quantity - lineAmount) < Math.abs(price * quantity - lineAmount)) {
              price = candidatePrice;
            }
            continue;
          }
          if (!quantity && !hsn) {
            nameParts.push(seg);
          }
        }

        const name = nameParts.join(" ").replace(/^\d{1,3}\.\s+/, "").trim();
        if (name && quantity > 0 && !/^(?:CGST|SGST|IGST|UTGST|Total|Sub\s*Total|Tax)/i.test(name)) {
          if (!price && quantity > 0) price = Number((lineAmount / quantity).toFixed(2));
          items.push({ name, hsn, quantity, unit, price, amount: lineAmount, category: "Trade" });
          continue;
        }
      }
    }

    const tabRowMatch = segments.length >= 4
      ? joined.match(/^(?:(\d{1,3})\.?\s+)?(.+?)\s+(\d{4,8})?\s*(\d+(?:\.\d+)?)\s*([A-Za-z.]{1,10})?\s+(?:\d+(?:\.\d+)?%\s+)?(\d[\d,]*(?:\.\d{1,4})?)\s+(?:\d+(?:\.\d+)?%\s+)?(\d[\d,]*\.\d{2})$/)
      : null;

    if (tabRowMatch) {
      const name = tabRowMatch[2].trim();
      const hsn = tabRowMatch[3] || "";
      const quantity = parseAmount(tabRowMatch[4]);
      const unit = tabRowMatch[5] || "";
      const price = parseAmount(tabRowMatch[6]);
      const lineAmount = parseAmount(tabRowMatch[7]);
      if (name && quantity > 0 && lineAmount >= 0 && !/^(?:CGST|SGST|IGST|UTGST|Total|Tax)/i.test(name)) {
        items.push({ name, hsn, quantity, unit, price, amount: lineAmount, category: "Trade" });
        continue;
      }
    }

    if (
      items.length > 0 &&
      segments.length <= 2 &&
      !/\d[\d,]*\.\d{2}$/.test(joined) &&
      !/^(?:Batch|Serial|Sl|Sr|HSN|GST|Note|Remark|Page|Code$|Carried|Brought)/i.test(joined) &&
      joined.length >= 2 &&
      joined.length <= 80
    ) {
      items[items.length - 1].name = `${items[items.length - 1].name} ${joined}`.trim();
    }
  }

  if (items.length === 0) {
    const compact = candidateLines.join(" ").replace(/\t+/g, " ").replace(/\s+/g, " ").trim();
    const itemPattern = /(?:^|\s)(\d{1,3})\.?\s+(.+?)\s+(\d{4,10})\s+(\d+(?:\.\d+)?)\s+([A-Za-z.]+)\s+(\d[\d,]*\.\d{2})\s+(\d[\d,]*\.\d{2})(?=\s+(?:\d{1,3}\.?\s+|Add\s*:|Less\s*:|CGST|SGST|IGST|Tax\s*Rate|Sub\s*Total|Total|Grand\s*Total|$))/gi;
    for (const match of compact.matchAll(itemPattern)) {
      items.push({
        name: match[2].trim(),
        hsn: match[3],
        quantity: parseAmount(match[4]),
        unit: match[5],
        price: parseAmount(match[6]),
        amount: parseAmount(match[7]),
        category: "Trade",
      });
    }
  }

  return items;
}

function extractSummaryAmounts(summaryLines: string[]) {
  const taxDetails: TaxDetail[] = [];
  const seenTaxes = new Set<string>();
  let freightAndForwardingCharges = 0;
  let roundOff = 0;
  let extractedGross = 0;
  let total = 0;

  for (let i = 0; i < summaryLines.length; i += 1) {
    const flat = summaryLines[i].replace(/\t+/g, " ").trim();
    if (/^(?:Terms\s*&?\s*Conditions|Bank\s*Details|E\.\s*&\s*O\.E|Receiver'?s?\s*Signature)/i.test(flat)) {
      break;
    }

    const taxMatch = flat.match(/^(?:Add\s*:\s*)?(CGST|SGST|IGST|UTGST)\b(?:[^0-9%]*?(\d+(?:\.\d+)?)\s*%)?.*?(\d[\d,]*\.\d{2})\s*$/i);
    if (taxMatch && !/Tax\s*Rate|HSN|Amt\./i.test(flat)) {
      const taxType = taxMatch[1].toUpperCase();
      const taxPercentage = taxMatch[2] ? parseAmount(taxMatch[2]) : 0;
      const taxAmount = parseAmount(taxMatch[3]);
      const key = `${taxType}:${taxPercentage}:${taxAmount}`;
      if (taxAmount > 0 && !seenTaxes.has(key)) {
        seenTaxes.add(key);
        taxDetails.push({ taxType, taxPercentage, taxAmount });
      }
      // If the previous line was just the standalone taxable subtotal (e.g. "350.00")
      if (!extractedGross && i > 0) {
        const prevFlat = summaryLines[i - 1].replace(/\t+/g, " ").trim();
        if (/^\d[\d,]*\.\d{2}$/.test(prevFlat)) {
          extractedGross = parseAmount(prevFlat);
        }
      }
    }

    const freightMatch = flat.match(/^(?:Add\s*:\s*)?(?:Freight(?:\s*&\s*Forwarding)?|Forwarding|Packing|Transport(?:ation)?|Delivery|Shipping)\s*(?:Charges?)?.*?(\d[\d,]*\.\d{2})\s*$/i);
    if (freightMatch) {
      freightAndForwardingCharges = parseAmount(freightMatch[1]);
    }

    const roundMatch = flat.match(/^(?:(Less)\s*:\s*|(?:Add)\s*:\s*)?Round(?:ed)?\s*Off(?:\s*\([^)]*\))?\s*[:.-]?\s*(\(?-?\d[\d,]*\.\d{2}\)?)\s*$/i);
    if (roundMatch) {
      const isNeg = Boolean(roundMatch[1]) || roundMatch[2].includes("-") || roundMatch[2].includes("(");
      const val = parseAmount(roundMatch[2].replace(/[()-]/g, ""));
      roundOff = isNeg ? -Math.abs(val) : val;
    }

    const grossMatch = flat.match(/^(?:Taxable\s*(?:Amount|Value)|Sub\s*Total|Gross\s*Amount)\s*[:.-]?\s*(?:[`₹]|Rs\.?|INR)?\s*(\d[\d,]*\.\d{2})\s*$/i);
    if (grossMatch) {
      extractedGross = parseAmount(grossMatch[1]);
    }

    const totalMatch = flat.match(/(?:Grand\s*Total|Total\s*Invoice\s*(?:Value|Amount)|Net\s*(?:Payable|Amount)|Total\s*Amount\s*(?:After|Incl\.?)\s*Tax|Bill\s*Amount)\b.*?(?:[`₹]|Rs\.?|INR)?\s*(\d[\d,]*\.\d{2})\s*$/i);
    if (totalMatch) {
      total = parseAmount(totalMatch[1]);
    }
  }

  return { taxDetails, freightAndForwardingCharges, roundOff, extractedGross, total };
}

export function parseFixedSalesInvoice(text: string, orgContext?: OrgInvoiceContext): ParsedSalesInvoice {
  const pages = splitIntoPages(text);
  const firstPage = pages[0] || [];
  const lastPage = pages[pages.length - 1] || firstPage;

  const billNumber = extractBillNumber(firstPage);
  const invoiceDate = extractBillDate(firstPage);
  const { parentCompanyDetails, customerCompanyDetails } = extractPartyBlocks(firstPage);

  // Parse items per page so multi-page repeated headers/footers never pollute item rows
  const products = pages.flatMap((pageLines) => parsePageTableItems(pageLines));

  // Summary taxes and grand total live on the last page (fallback to all lines if split unusually)
  let summary = extractSummaryAmounts(lastPage);
  if (!summary.total && pages.length > 1) {
    summary = extractSummaryAmounts(pages.flat());
  }
  const { taxDetails, freightAndForwardingCharges, roundOff, extractedGross, total } = summary;

  const orgGst = normalizeGst(orgContext?.gst);
  const parentGst = normalizeGst(parentCompanyDetails.gst);
  const customerGst = normalizeGst(customerCompanyDetails.gst);
  const orgName = normalizeMatchText(orgContext?.name);
  const parentName = normalizeMatchText(parentCompanyDetails.name);
  const customerName = normalizeMatchText(customerCompanyDetails.name);

  let billType: "Purchase" | "Sale" = "Sale";
  if (orgGst && customerGst && orgGst === customerGst) {
    billType = "Purchase";
  } else if (orgGst && parentGst && orgGst === parentGst) {
    billType = "Sale";
  } else if (orgName && customerName && (customerName.includes(orgName) || orgName.includes(customerName))) {
    billType = "Purchase";
  } else if (orgName && parentName && (parentName.includes(orgName) || orgName.includes(parentName))) {
    billType = "Sale";
  }

  const counterparty = billType === "Sale" ? customerCompanyDetails : parentCompanyDetails;
  const fallbackCounterparty = billType === "Sale" ? parentCompanyDetails : customerCompanyDetails;
  const vendor = counterparty.name || counterparty.gst ? counterparty : fallbackCounterparty;

  const itemTotal = Number(products.reduce((sum, item) => sum + item.amount, 0).toFixed(2));
  const grossAmount = itemTotal > 0 ? itemTotal : extractedGross;
  const taxAmount = Number(taxDetails.reduce((sum, tax) => sum + tax.taxAmount, 0).toFixed(2));
  const amount = total > 0 ? total : Number((grossAmount + freightAndForwardingCharges + taxAmount + roundOff).toFixed(2));

  const warnings: string[] = [];
  if (!text.trim()) warnings.push("PDF contains no selectable text (scanned/image PDF).");
  if (!billNumber) warnings.push("Invoice number was not found.");
  if (!invoiceDate) warnings.push("Invoice date was not found.");
  if (!vendor.name) warnings.push("Company name was not found.");
  if (!products.length) warnings.push("No invoice items were parsed.");
  if (products.length && extractedGross > 0 && Math.abs(itemTotal - extractedGross) > 0.5) {
    warnings.push("Item total does not match taxable amount.");
  }
  if (total && Math.abs(grossAmount + freightAndForwardingCharges + taxAmount + roundOff - total) > 0.5) {
    warnings.push("Taxable amount, freight, tax, and total do not reconcile.");
  }

  return {
    billNumber,
    date: invoiceDate,
    vendorName: vendor.name,
    vendorGst: vendor.gst,
    vendorAddress: vendor.address,
    vendorPhone: vendor.phoneNumbers,
    products,
    taxDetails,
    grossAmount,
    taxAmount,
    freightAndForwardingCharges,
    roundOff,
    amount,
    billType,
    parentCompanyDetails,
    customerCompanyDetails,
    validation: { valid: warnings.length === 0, warnings },
  };
}
