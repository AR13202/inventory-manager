import { preprocessImage } from "./ocr/imagePreprocessor";
import { cleanOCRText } from "./ocr/ocrCleanup";
import { runOCR } from "./ocr/ocrWorker";

export interface OrgMatchInput {
  name?: string;
  gst?: string;
}

export interface OrgMatchResult {
  matched: boolean;
  matchType: "exact" | "fuzzy" | "gst" | "none";
  matchedText?: string;
  detectedOrgName?: string;
}

const LEGAL_SUFFIXES = new Set([
  "pvt",
  "private",
  "ltd",
  "limited",
  "llp",
  "inc",
  "incorporated",
  "corp",
  "corporation",
  "co",
  "company",
  "enterprises",
  "enterprise",
  "industries",
  "industry",
  "traders",
  "trader",
  "trading",
  "associates",
  "solutions",
  "services",
  "agencies",
  "ms",
]);

const STOP_WORDS = new Set(["the", "and", "of", "for", "in", "at", "by", "to"]);

const HEADER_NOISE_REGEX =
  /^(?:TAX\s*INVOICE|RETAIL\s*INVOICE|PROFORMA\s*INVOICE|INVOICE|BILL\s*OF\s*SUPPLY|CASH\s*MEMO|CREDIT\s*NOTE|DEBIT\s*NOTE|CHALLAN|ORIGINAL(?:\s*COPY)?|DUPLICATE(?:\s*COPY)?|TRIPLICATE(?:\s*COPY)?|OFFICE\s*COPY|CUSTOMER\s*COPY|PAGE\s*\d+|GST(?:IN)?|PAN|CIN|TEL|PH(?:ONE)?|MOB(?:ILE)?|EMAIL|E-MAIL|WEBSITE|DATE|DATED|INVOICE\s*NO|BILL\s*NO|PLACE\s*OF\s*SUPPLY|REVERSE\s*CHARGE|VEHICLE\s*NO|TRANSPORT|BILLED\s*TO|SHIPPED\s*TO|BUYER|CONSIGNEE|S\.?N\.?|SL\.?\s*NO|DESCRIPTION|PARTICULARS|HSN|QTY|UNIT|PRICE|RATE|AMOUNT|TOTAL|GRAND\s*TOTAL|SUB\s*TOTAL|TAX\s*RATE|RUPEES|BANK\s*DETAILS|TERMS|E\.?\s*&\s*O\.?E|AUTHORISED\s*SIGNATORY|RECEIVER'?S?\s*SIGNATURE)\b/i;

const COMPANY_HINT_REGEX =
  /\b(?:PVT\.?|PRIVATE|LTD\.?|LIMITED|LLP|INC\.?|CORP\.?|COMPANY|CO\.?|ENTERPRISES|INDUSTRIES|TRADERS|TRADING|ENGINEERING|SYSTEMS|PNEUMATICS|ASSOCIATES|SOLUTIONS|SERVICES|AGENCIES|WORKS|MOTORS|ELECTRONICS|METALS|HARDWARE|DISTRIBUTORS|EXPORTS|IMPORTS)\b/i;

const ABBREVIATION_MAP: Record<string, string> = {
  engg: "engineering",
  eng: "engineering",
  ind: "industries",
  mfg: "manufacturing",
  sys: "systems",
  tech: "technologies",
  intl: "international",
  ent: "enterprises",
  trd: "traders",
};

export function normalizeOrgText(value: string): string {
  const base = String(value || "")
    .replace(/[™®©]/g, " ")
    .replace(/&/g, " and ")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!base) return "";
  return base
    .split(" ")
    .map((token) => ABBREVIATION_MAP[token] || token)
    .join(" ");
}

function getCoreTokens(normalized: string): string[] {
  const tokens = normalized.split(" ").filter(Boolean);
  const meaningful = tokens.filter((t) => !LEGAL_SUFFIXES.has(t) && !STOP_WORDS.has(t));
  if (meaningful.length > 0) return meaningful;
  const nonStop = tokens.filter((t) => !STOP_WORDS.has(t));
  return nonStop.length > 0 ? nonStop : tokens;
}

function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }

  return prev[n];
}

function stringSimilarity(a: string, b: string): number {
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 0;
  return 1 - levenshteinDistance(a, b) / maxLen;
}

function cleanCandidateOrgLine(raw: string): string {
  return raw
    .replace(/^(?:For|Billed\s*to|Bill\s*to|Buyer(?:\s*\(Bill\s*to\))?|Shipped\s*to|Customer|Party|M\/s\.?)\s*[:.-]?\s*/i, "")
    .replace(/\bGST(?:IN)?(?:\s*\/\s*UIN)?\s*[:.-]?\s*[0-9A-Z]{15}\b/gi, "")
    .replace(/[|•]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isLikelyCompanyCandidate(line: string): boolean {
  if (!line || line.length < 3 || line.length > 90) return false;
  if (HEADER_NOISE_REGEX.test(line)) return false;
  if (/^\d[\d\s,./-]*$/.test(line)) return false;
  if (/\b(?:PLOT\s*NO|SHOP\s*NO|ROAD|STREET|PHASE|SECTOR|INDUSTRIAL\s*AREA|NAGAR|COLONY|MARKET|FLOOR|PIN|CHANDIGARH|MOHALI|DELHI|MUMBAI|PUNJAB|HARYANA)\b/i.test(line) && !COMPANY_HINT_REGEX.test(line)) {
    return false;
  }
  if (!/[a-zA-Z]{3,}/.test(line)) return false;
  return true;
}

export function extractDetectedOrgName(rawText: string): string | undefined {
  const lines = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length === 0) return undefined;

  const candidates: Array<{ name: string; score: number }> = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // 1. "For <COMPANY NAME>" near signatory
    const forMatch = line.match(/^For\s+([A-Za-z0-9&.,'\-\s™®()]{3,70})$/i);
    if (forMatch) {
      const cleaned = cleanCandidateOrgLine(forMatch[1]);
      if (isLikelyCompanyCandidate(cleaned)) {
        candidates.push({ name: cleaned, score: 100 });
      }
    }

    // 2. Top header lines (issuer/seller letterhead)
    if (i < 10) {
      const cleaned = cleanCandidateOrgLine(line);
      if (isLikelyCompanyCandidate(cleaned)) {
        const hintBonus = COMPANY_HINT_REGEX.test(cleaned) ? 35 : 0;
        const upperBonus = cleaned === cleaned.toUpperCase() ? 15 : 0;
        candidates.push({ name: cleaned, score: 60 + hintBonus + upperBonus - i * 2 });
      }
    }

    // 3. Line immediately following "Billed to" / "Buyer" / "Shipped to" / "Consignee" / "M/s"
    if (/^(?:Billed\s*to|Bill\s*to|Buyer(?:\s*\(Bill\s*to\))?|Shipped\s*to|Ship\s*to|Consignee|M\/s\.?)\b/i.test(line)) {
      const sameLine = cleanCandidateOrgLine(line.split(/\b(?:Shipped\s*to|Consignee)\s*:/i)[0]);
      if (isLikelyCompanyCandidate(sameLine)) {
        candidates.push({ name: sameLine, score: 75 + (COMPANY_HINT_REGEX.test(sameLine) ? 20 : 0) });
      } else if (lines[i + 1]) {
        const nextCleaned = cleanCandidateOrgLine(lines[i + 1]);
        if (isLikelyCompanyCandidate(nextCleaned)) {
          candidates.push({ name: nextCleaned, score: 75 + (COMPANY_HINT_REGEX.test(nextCleaned) ? 20 : 0) });
        }
      }
    }

    // 4. Strong company keyword anywhere in top half
    if (i < 25 && COMPANY_HINT_REGEX.test(line)) {
      const cleaned = cleanCandidateOrgLine(line);
      if (isLikelyCompanyCandidate(cleaned)) {
        candidates.push({ name: cleaned, score: 70 });
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.name;
}

export function matchOrganizationInText(rawText: string, org: OrgMatchInput): OrgMatchResult {
  const orgName = String(org.name || "").trim();
  const orgGst = String(org.gst || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const normalizedOrg = normalizeOrgText(orgName);

  if (!normalizedOrg && !orgGst) {
    return { matched: false, matchType: "none" };
  }

  const normalizedFull = normalizeOrgText(rawText);
  const coreTokens = getCoreTokens(normalizedOrg);
  const coreOrg = coreTokens.join(" ");

  // 1. Direct normalized full or core name substring match
  if (normalizedOrg && normalizedOrg.length >= 3) {
    const escapedFull = normalizedOrg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(?:^| )${escapedFull}(?: |$)`).test(normalizedFull)) {
      return { matched: true, matchType: "exact", matchedText: orgName };
    }
  }

  if (coreOrg && coreOrg.length >= 4) {
    const escapedCore = coreOrg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(?:^| )${escapedCore}(?: |$)`).test(normalizedFull)) {
      return { matched: true, matchType: "exact", matchedText: coreOrg };
    }
  }

  // 2. GSTIN check (useful when OCR distorts company name font/logo)
  if (orgGst && orgGst.length === 15) {
    const compactText = rawText.toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (compactText.includes(orgGst)) {
      return { matched: true, matchType: "gst", matchedText: orgGst };
    }
  }

  // 3. Fuzzy / OCR-typo tolerant sliding window match across each line (and adjacent wrapped lines)
  if (coreTokens.length > 0) {
    const rawLines = rawText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const lines = [...rawLines];
    for (let i = 0; i < rawLines.length - 1; i++) {
      lines.push(`${rawLines[i]} ${rawLines[i + 1]}`);
    }
    const fullTokens = normalizedOrg.split(" ").filter(Boolean);
    let bestScore = 0;
    let bestLine = "";

    for (const line of lines) {
      const normLine = normalizeOrgText(line);
      if (!normLine) continue;
      const lineWords = normLine.split(" ").filter(Boolean);
      if (lineWords.length === 0) continue;

      const minWindow = Math.max(1, coreTokens.length - 1);
      const maxWindow = Math.min(lineWords.length, Math.max(coreTokens.length, fullTokens.length) + 2);

      for (let w = minWindow; w <= maxWindow; w++) {
        for (let start = 0; start <= lineWords.length - w; start++) {
          const windowWords = lineWords.slice(start, start + w);
          const windowStr = windowWords.join(" ");

          const fullSim = stringSimilarity(windowStr, normalizedOrg);
          const coreSim = coreOrg.length >= 4 ? stringSimilarity(windowStr, coreOrg) : 0;

          // Token-wise best match for core tokens inside this window
          let tokenMatchedCount = 0;
          let tokenSimSum = 0;
          for (const targetTok of coreTokens) {
            let bestTokSim = 0;
            for (const candTok of windowWords) {
              const sim = stringSimilarity(candTok, targetTok);
              if (sim > bestTokSim) bestTokSim = sim;
            }
            if (bestTokSim >= 0.72) {
              tokenMatchedCount += 1;
              tokenSimSum += bestTokSim;
            }
          }

          const allCoreMatched = tokenMatchedCount === coreTokens.length && coreTokens.length >= 2;
          const avgTokenSim = tokenMatchedCount > 0 ? tokenSimSum / coreTokens.length : 0;
          const candidateScore = Math.max(fullSim, coreSim, allCoreMatched ? avgTokenSim : 0);

          if (candidateScore > bestScore) {
            bestScore = candidateScore;
            bestLine = line;
          }

          const strongStringMatch =
            (normalizedOrg.length >= 6 && fullSim >= 0.78) ||
            (coreOrg.length >= 6 && coreSim >= 0.78);

          if (strongStringMatch || (allCoreMatched && avgTokenSim >= 0.8)) {
            return { matched: true, matchType: "fuzzy", matchedText: line };
          }
        }
      }
    }

    if (bestScore >= 0.8 && bestLine) {
      return { matched: true, matchType: "fuzzy", matchedText: bestLine };
    }
  }

  return {
    matched: false,
    matchType: "none",
    detectedOrgName: extractDetectedOrgName(rawText),
  };
}

async function dataUrlToBytes(url: string): Promise<Uint8Array> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error("Unable to read bill file for organization check.");
  }
  return new Uint8Array(await response.arrayBuffer());
}

async function extractTextFromFirstPdfPage(url: string): Promise<string> {
  const pdfjsWorker = await import("pdfjs-dist/legacy/build/pdf.worker.mjs");
  const pdfjsGlobal = globalThis as typeof globalThis & {
    pdfjsWorker?: { WorkerMessageHandler?: unknown };
  };
  if (!pdfjsGlobal.pdfjsWorker?.WorkerMessageHandler) {
    pdfjsGlobal.pdfjsWorker = pdfjsWorker;
  }

  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const bytes = await dataUrlToBytes(url);
  const pdfDoc = await pdfjs.getDocument({ data: bytes, useWorkerFetch: false, isEvalSupported: false }).promise;
  const page = await pdfDoc.getPage(1);
  const content = await page.getTextContent();
  const text = (content.items as Array<{ str?: string; hasEOL?: boolean }>)
    .map((item) => (item.str || "") + (item.hasEOL ? "\n" : " "))
    .join("")
    .replace(/[ \t]+/g, " ")
    .trim();

  if (text.length >= 20) {
    return cleanOCRText(text);
  }

  // Fallback for scanned/image-only PDFs: render page 1 to canvas and run OCR
  if (typeof document !== "undefined") {
    const viewport = page.getViewport({ scale: 2.0 });
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    const context = canvas.getContext("2d");
    if (context) {
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: context, viewport }).promise;
      const pageImageUrl = canvas.toDataURL("image/png");
      const preprocessed = await preprocessImage(pageImageUrl, {
        maxDimension: 2200,
        mode: "illumination-normalized",
        sharpen: true,
        cleanBorders: true,
      });
      const ocr = await runOCR(preprocessed, { psm: "4" });
      return cleanOCRText(ocr.text);
    }
  }

  return cleanOCRText(text);
}

export async function verifyFirstBillPhotoOrg(
  photo: { url: string; resourceType?: string; mimeType?: string },
  org: OrgMatchInput
): Promise<OrgMatchResult> {
  const isPdf =
    Boolean(photo.mimeType?.includes("pdf")) ||
    photo.resourceType === "raw" ||
    photo.url.startsWith("data:application/pdf");

  let parsedText = "";
  if (isPdf) {
    parsedText = await extractTextFromFirstPdfPage(photo.url);
  } else {
    const preprocessed = await preprocessImage(photo.url, {
      maxDimension: 2200,
      mode: "illumination-normalized",
      sharpen: true,
      cleanBorders: true,
    });
    const ocr = await runOCR(preprocessed, { psm: "4" });
    parsedText = cleanOCRText(ocr.text);
  }

  if (!parsedText.trim()) {
    throw new Error("No readable text found on first bill photo.");
  }

  return matchOrganizationInText(parsedText, org);
}
