"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { Virtuoso } from "react-virtuoso";
import { useSearchParams } from "next/navigation";
import { AlertCircle, ArrowLeft, CheckCircle2, Cpu, Edit, FileText, Filter, Plus, RefreshCw, Search, Send, SlidersHorizontal, Sparkles, Trash2, Upload, X } from "lucide-react";
import { useAuth } from "@/context/AuthContext";
import { useOrg } from "@/context/OrgContext";
import { auth } from "@/utils/firebase";
import type { TelegramBillJobRecord } from "@/types/telegramBills";
import { addBillItem, BillItem, BillTaxDetail, deleteBillItem, subscribeToBills, updateBillItem } from "@/utils/firebaseHelpers/bills";
import {
    addCompanyLedgerEntry,
    Company,
    CompanyLedgerEntry,
    deleteCompanyLedgerEntry,
    ensureCompanyProfile,
    removeBillFromCompanyReceipts,
    subscribeToCompanies,
    updateCompanyLedgerEntry
} from "@/utils/firebaseHelpers/companies";
import { InventoryItem, reconcileInventoryForBillUpdate, subscribeToInventory, syncInventoryFromBill } from "@/utils/firebaseHelpers/inventory";
import { createBillNumber, getBillAssetUrl, normalizeBillType, sanitizeBillNumber } from "@/utils/billHelpers";
import { formatCurrencyINR } from "@/utils/formatters";
import { scanReceipt } from "@/utils/geminiScanner";
import { compressImageForUpload } from "@/utils/imageCompressor";
import { openNativeDatePicker } from "@/utils/nativeDatePicker";

type FormState = Partial<BillItem> & { vendorGst?: string; vendorAddress?: string; vendorPhone?: string };
type BillFilter = "All" | "Purchase" | "Sale";
type BillSort = "dateDesc" | "dateAsc" | "billNumber" | "companyName";

const DECIMAL_INPUT_PATTERN = /^\d*(\.\d*)?$/;
const SIGNED_DECIMAL_INPUT_PATTERN = /^-?\d*(\.\d*)?$/;

const toFormNumber = (value: string | number | undefined) => {
    if (value === undefined || value === null) return "";
    return String(value);
};

const parseNumericValue = (value: string | number | undefined) => {
    if (typeof value === "number") {
        return Number.isFinite(value) ? value : 0;
    }
    const trimmed = String(value || "").trim();
    if (!trimmed || trimmed === "-" || trimmed === "." || trimmed === "-.") return 0;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : 0;
};

const getRoundOffSign = (value: string | number | undefined) => {
    const parsed = parseNumericValue(value);
    return parsed < 0 ? "negative" : "positive";
};

const applyRoundOffSign = (value: string | number | undefined, sign: "positive" | "negative") => {
    const numeric = Math.abs(parseNumericValue(value));
    if (!numeric) return "";
    return sign === "negative" ? `-${numeric}` : String(numeric);
};

const isValidNumericInput = (value: string, allowNegative = false) => {
    const pattern = allowNegative ? SIGNED_DECIMAL_INPUT_PATTERN : DECIMAL_INPUT_PATTERN;
    return pattern.test(value);
};

const toLedgerGateway = (paidType: BillItem["paidType"]) => {
    if (paidType === "Cheque") return "cheque" as const;
    if (paidType === "Cash") return "cash" as const;
    if (paidType === "UPI") return "upi" as const;
    return "bank transfer" as const;
};

const emptyForm = (): FormState => ({
    billNumber: "",
    vendorName: "",
    vendorGst: "",
    vendorAddress: "",
    vendorPhone: "",
    billType: "Purchase",
    date: new Date().toISOString().split("T")[0],
    products: [{ name: "", quantity: "", unit: "", price: "", hsn: "", category: "Trade" }],
    taxDetails: [],
    taxAmount: 0,
    freightAndForwardingCharges: "",
    roundOff: "",
    grossAmount: 0,
    amount: 0,
    paymentStatus: "Unpaid",
    paidDate: "",
    paidType: "NEFT/IMPS",
    chequeNumber: "",
    isScanned: false,
    photoUrl: "",
    photoPublicId: "",
    photoResourceType: "image",
    fileHash: "",
    fileName: "",
    fileMimeType: "",
    photos: []
});

const DEFAULT_TAX_RATES: Record<string, string> = {
    "CGST": "9",
    "SGST": "9",
    "IGST": "18",
    "UTGST": "9",
    "Tax": "18"
};

const getTaxableAmount = (
    products: BillItem["products"] | undefined,
    freightValue: string | number | undefined,
) =>
    (products || []).reduce(
        (sum, product) =>
            sum + parseNumericValue(product.quantity) * parseNumericValue(product.price),
        0,
    ) + parseNumericValue(freightValue);

const recalculateTaxDetails = (
    taxDetails: BillTaxDetail[] | undefined,
    taxableAmount: number,
) =>
    (taxDetails || []).map((tax) => {
        const percentage = parseNumericValue(tax.taxPercentage);
        return percentage > 0
            ? {
                ...tax,
                taxAmount: toFormNumber(
                    Number(((taxableAmount * percentage) / 100).toFixed(2)),
                ),
            }
            : tax;
    });

const calculateAutoRoundOff = (grossAmount: number, taxAmount: number, freightValue: string | number | undefined) => {
    const rawSubtotal = grossAmount + taxAmount + parseNumericValue(freightValue);
    const rounded = Math.round(rawSubtotal);
    const diff = Number((rounded - rawSubtotal).toFixed(2));
    return diff === 0 ? "0" : String(diff);
};

const recalc = (form: FormState, options: { autoRoundOff?: boolean } = {}) => {
    const grossAmount = (form.products || []).reduce((s, p) => s + parseNumericValue(p.quantity) * parseNumericValue(p.price), 0);
    const taxAmount = (form.taxDetails || []).reduce((s, t) => s + parseNumericValue(t.taxAmount), 0);
    const freight = parseNumericValue(form.freightAndForwardingCharges);

    let roundOff = form.roundOff;
    if (options.autoRoundOff) {
        roundOff = calculateAutoRoundOff(grossAmount, taxAmount, form.freightAndForwardingCharges);
    }

    const roundOffVal = parseNumericValue(roundOff);
    const amount = Number((grossAmount + taxAmount + freight + roundOffVal).toFixed(2));
    return { grossAmount, taxAmount, roundOff, amount };
};

const readDataUrl = (file: Blob) => new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Failed to read file."));
    reader.readAsDataURL(file);
});

const formatReviewWarnings = (reason?: string | string[]) => {
    if (!reason) return [];
    return Array.isArray(reason) ? reason.filter(Boolean) : [reason];
};

const hashFile = async (file: File) => {
    const buffer = await file.arrayBuffer();
    const digest = await crypto.subtle.digest("SHA-256", buffer);
    return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
};

const sameBillNumber = (a?: string, b?: string) => sanitizeBillNumber(a).toLowerCase() === sanitizeBillNumber(b).toLowerCase();

export default function BillsPage() {
    const { user } = useAuth();
    const { activeOrg } = useOrg();
    const searchParams = useSearchParams();
    const fileRef = useRef<HTMLInputElement>(null);
    const companyDropdownRef = useRef<HTMLDivElement>(null);

    const [bills, setBills] = useState<BillItem[]>([]);
    const [companies, setCompanies] = useState<Company[]>([]);
    const [inventory, setInventory] = useState<InventoryItem[]>([]);
    const [telegramJobs, setTelegramJobs] = useState<TelegramBillJobRecord[]>([]);
    const [telegramJobsLoading, setTelegramJobsLoading] = useState(false);
    const [telegramJobBusyId, setTelegramJobBusyId] = useState<string | null>(null);
    const [reviewingJob, setReviewingJob] = useState<TelegramBillJobRecord | null>(null);
    const [loading, setLoading] = useState(true);
    const [query, setQuery] = useState("");
    const [billFilter, setBillFilter] = useState<BillFilter>("All");
    const [billSort, setBillSort] = useState<BillSort>("dateDesc");
    const [fromDate, setFromDate] = useState("");
    const [toDate, setToDate] = useState("");
    const [showMobileFilters, setShowMobileFilters] = useState(false);
    const [pendingBillFilter, setPendingBillFilter] = useState<BillFilter>("All");
    const [pendingBillSort, setPendingBillSort] = useState<BillSort>("dateDesc");
    const [pendingFromDate, setPendingFromDate] = useState("");
    const [pendingToDate, setPendingToDate] = useState("");
    const [editingId, setEditingId] = useState<string | null>(null);
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [showForm, setShowForm] = useState(searchParams.get("mode") === "new");
    const [form, setForm] = useState<FormState>(emptyForm());
    const [parsedCompanies, setParsedCompanies] = useState<{ parent: any; customer: any } | null>(null);
    const [previewSrc, setPreviewSrc] = useState("");
    const [previewLabel, setPreviewLabel] = useState("");
    const [error, setError] = useState("");
    const [busy, setBusy] = useState(false);
    const [scanning, setScanning] = useState(false);
    const [scanProgress, setScanProgress] = useState("");
    const [currentModel, setCurrentModel] = useState("");
    const [scannedModel, setScannedModel] = useState("");
    const [showCompanySuggestions, setShowCompanySuggestions] = useState(false);

    const loadTelegramJobs = async (silent = false) => {
        if (!activeOrg || !user) return;
        if (!silent) setTelegramJobsLoading(true);
        try {
            const token = await auth.currentUser?.getIdToken();
            if (!token) return;
            const response = await fetch(`/api/telegram-bills/jobs?orgId=${encodeURIComponent(activeOrg.orgId)}`, {
                headers: { Authorization: `Bearer ${token}` }
            });
            const data = await response.json();
            if (response.ok && Array.isArray(data.jobs)) {
                setTelegramJobs(data.jobs);
            }
        } catch (jobsError) {
            console.error("Failed to load Telegram bill jobs:", jobsError);
        } finally {
            if (!silent) setTelegramJobsLoading(false);
        }
    };

    useEffect(() => {
        if (!activeOrg || !user) return;
        const unsubBills = subscribeToBills(activeOrg.orgId, (items) => {
            setBills(items);
            setLoading(false);
        });
        const unsubInventory = subscribeToInventory(activeOrg.orgId, setInventory);
        const unsubCompanies = subscribeToCompanies(activeOrg.orgId, setCompanies);
        loadTelegramJobs();
        return () => {
            unsubBills();
            unsubInventory();
            unsubCompanies();
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeOrg, user]);

    useEffect(() => {
        if (!telegramJobs.some((job) => job.status === "queued" || job.status === "processing")) return;
        const timer = window.setInterval(() => {
            loadTelegramJobs(true);
        }, 5000);
        return () => window.clearInterval(timer);
    }, [telegramJobs, activeOrg?.orgId]);

    useEffect(() => {
        const mode = searchParams.get("mode");
        const id = searchParams.get("id");
        if (mode === "new") {
            openNew();
        } else if (mode === "edit" && id && bills.length > 0) {
            const bill = bills.find((b) => b.id === id);
            if (bill) openEdit(bill);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [searchParams, bills]);

    useEffect(() => {
        const onPointerDown = (event: MouseEvent) => {
            if (!companyDropdownRef.current?.contains(event.target as Node)) {
                setShowCompanySuggestions(false);
            }
        };
        document.addEventListener("mousedown", onPointerDown);
        return () => document.removeEventListener("mousedown", onPointerDown);
    }, []);

    const filtered = useMemo(() => {
        const q = query.trim().toLowerCase();

        return [...bills].filter((bill) => {
            const matchesFilter = billFilter === "All" ? true : bill.billType === billFilter;
            const matchesFromDate = fromDate ? bill.date >= fromDate : true;
            const matchesToDate = toDate ? bill.date <= toDate : true;
            const amountString = String(Number(bill.amount || 0));
            const amountFormatted = formatCurrencyINR(Number(bill.amount || 0)).toLowerCase();
            const matchesQuery = !q
                ? true
                : (bill.vendorName || "").toLowerCase().includes(q)
                || (bill.billNumber || "").toLowerCase().includes(q)
                || amountString.includes(q)
                || amountFormatted.includes(q);
            return matchesFilter && matchesFromDate && matchesToDate && matchesQuery;
        }).sort((a, b) => {
            if (billSort === "dateAsc" || billSort === "dateDesc") {
                const aTime = a.date ? new Date(a.date).getTime() : 0;
                const bTime = b.date ? new Date(b.date).getTime() : 0;
                const dateComparison = billSort === "dateAsc" ? aTime - bTime : bTime - aTime;
                if (dateComparison !== 0) return dateComparison;

                const billNumberComparison = String(a.billNumber || a.id || "").localeCompare(
                    String(b.billNumber || b.id || ""),
                    undefined,
                    { numeric: true, sensitivity: "base" },
                );
                return billSort === "dateAsc" ? billNumberComparison : -billNumberComparison;
            }

            if (billSort === "billNumber") {
                return String(a.billNumber || a.id || "").localeCompare(String(b.billNumber || b.id || ""), undefined, { numeric: true, sensitivity: "base" });
            }

            return String(a.vendorName || "").localeCompare(String(b.vendorName || ""), undefined, { sensitivity: "base" });
        });
    }, [bills, query, billFilter, billSort, fromDate, toDate]);

    const selected = useMemo(() => bills.find((bill) => bill.id === selectedId) || null, [bills, selectedId]);
    const purchaseCount = useMemo(() => bills.filter((bill) => bill.billType === "Purchase").length, [bills]);
    const saleCount = useMemo(() => bills.filter((bill) => bill.billType === "Sale").length, [bills]);
    const companySuggestions = useMemo(() => {
        const vendorName = String(form.vendorName || "").trim().toLowerCase();
        if (!vendorName) return [];
        return companies
            .filter((company) => company.name.toLowerCase().includes(vendorName))
            .slice(0, 6);
    }, [companies, form.vendorName]);
    const showListPanel = !showForm && !selected;
    const hideMobileAddButton = !showListPanel || showMobileFilters;

    const openMobileFilters = () => {
        setPendingBillFilter(billFilter);
        setPendingBillSort(billSort);
        setPendingFromDate(fromDate);
        setPendingToDate(toDate);
        setShowMobileFilters(true);
    };

    const applyMobileFilters = () => {
        setBillFilter(pendingBillFilter);
        setBillSort(pendingBillSort);
        setFromDate(pendingFromDate);
        setToDate(pendingToDate);
        setShowMobileFilters(false);
    };

    const clearMobileFilters = () => {
        setPendingBillFilter("All");
        setPendingBillSort("dateDesc");
        setPendingFromDate("");
        setPendingToDate("");
        setBillFilter("All");
        setBillSort("dateDesc");
        setFromDate("");
        setToDate("");
    };

    const openNew = () => {
        setEditingId(null);
        setSelectedId(null);
        setReviewingJob(null);
        setForm(emptyForm());
        setParsedCompanies(null);
        setPreviewSrc("");
        setPreviewLabel("");
        setError("");
        setShowForm(true);
        setShowCompanySuggestions(false);
    };

    const closeDetail = () => {
        setShowForm(false);
        setEditingId(null);
        setSelectedId(null);
        setReviewingJob(null);
        setForm(emptyForm());
        setParsedCompanies(null);
        setPreviewSrc("");
        setPreviewLabel("");
        setError("");
        setShowCompanySuggestions(false);
    };

    const openEdit = (bill: BillItem) => {
        setSelectedId(null);
        setReviewingJob(null);
        setEditingId(bill.id || null);
        setForm({
            ...bill,
            products: (bill.products || []).map((product) => ({
                ...product,
                quantity: toFormNumber(product.quantity),
                price: toFormNumber(product.price)
            })),
            taxDetails: (bill.taxDetails || []).map((tax) => ({
                ...tax,
                taxPercentage: toFormNumber(tax.taxPercentage),
                taxAmount: toFormNumber(tax.taxAmount)
            })),
            billType: normalizeBillType(bill.billType),
            freightAndForwardingCharges: toFormNumber(bill.freightAndForwardingCharges),
            roundOff: toFormNumber(bill.roundOff),
            paymentStatus: bill.paymentStatus || "Unpaid",
            paidDate: bill.paidDate || "",
            paidType: bill.paidType || "NEFT/IMPS",
            chequeNumber: bill.chequeNumber || "",
            photos: bill.photos || (bill.photoUrl ? [{
                url: bill.photoUrl,
                publicId: bill.photoPublicId || "",
                resourceType: bill.photoResourceType || "image",
                name: bill.fileName || "",
                mimeType: bill.fileMimeType || "",
                hash: bill.fileHash || ""
            }] : [])
        });
        setPreviewSrc(getBillAssetUrl(bill));
        setPreviewLabel(bill.fileName || bill.billNumber);
        setError("");
        setShowForm(true);
        setShowCompanySuggestions(false);
    };

    const openSelected = (billId: string | null) => {
        setShowForm(false);
        setSelectedId(billId);
        setError("");
    };

    const setProduct = (index: number, key: string, value: string) => {
        const products = [...(form.products || [])];
        products[index] = { ...products[index], [key]: value };
        if (key === "name") {
            const found = inventory.find((item) => item.name.toLowerCase() === String(value).toLowerCase());
            if (found) {
                products[index].hsn = found.hsn;
                products[index].unit = found.unit || "";
                products[index].category = found.category || "Trade";
            }
        }

        // Freight is part of the taxable value, together with product totals.
        const taxableAmount = getTaxableAmount(products, form.freightAndForwardingCharges);
        const updatedTaxDetails = recalculateTaxDetails(form.taxDetails, taxableAmount);

        setForm((current) => {
            const updated = { ...current, products, taxDetails: updatedTaxDetails };
            return { ...updated, ...recalc(updated, { autoRoundOff: true }) };
        });
    };

    const setTaxType = (index: number, taxType: string) => {
        const taxDetails = [...(form.taxDetails || [])];
        const defaultRate = DEFAULT_TAX_RATES[taxType] !== undefined ? DEFAULT_TAX_RATES[taxType] : (taxDetails[index]?.taxPercentage || "9");
        const taxableAmount = getTaxableAmount(form.products, form.freightAndForwardingCharges);
        const pctVal = parseNumericValue(defaultRate);
        const calcAmount = taxableAmount > 0 && pctVal > 0 ? toFormNumber(Number(((taxableAmount * pctVal) / 100).toFixed(2))) : toFormNumber(taxDetails[index]?.taxAmount);

        taxDetails[index] = {
            ...taxDetails[index],
            taxType,
            taxPercentage: defaultRate,
            taxAmount: calcAmount
        };

        setForm((current) => {
            const updated = { ...current, taxDetails };
            return { ...updated, ...recalc(updated, { autoRoundOff: true }) };
        });
    };

    const setTaxPercentage = (index: number, taxPercentage: string) => {
        if (!isValidNumericInput(taxPercentage)) return;
        const taxDetails = [...(form.taxDetails || [])];
        const taxableAmount = getTaxableAmount(form.products, form.freightAndForwardingCharges);
        const pctVal = parseNumericValue(taxPercentage);
        const calcAmount = taxableAmount > 0 && pctVal > 0 ? toFormNumber(Number(((taxableAmount * pctVal) / 100).toFixed(2))) : (taxPercentage === "" ? "0" : toFormNumber(taxDetails[index]?.taxAmount));

        taxDetails[index] = {
            ...taxDetails[index],
            taxPercentage,
            taxAmount: calcAmount
        };

        setForm((current) => {
            const updated = { ...current, taxDetails };
            return { ...updated, ...recalc(updated, { autoRoundOff: true }) };
        });
    };

    const setTaxAmount = (index: number, taxAmount: string) => {
        if (!isValidNumericInput(taxAmount)) return;
        const taxDetails = [...(form.taxDetails || [])];
        taxDetails[index] = {
            ...taxDetails[index],
            taxAmount
        };

        setForm((current) => {
            const updated = { ...current, taxDetails };
            return { ...updated, ...recalc(updated, { autoRoundOff: true }) };
        });
    };

    const addTaxRow = () => {
        const currentTaxes = form.taxDetails || [];
        let nextType = "CGST";
        let nextRate = "9";
        const hasCGST = currentTaxes.some((t) => t.taxType === "CGST");
        const hasSGST = currentTaxes.some((t) => t.taxType === "SGST");
        if (hasCGST && !hasSGST) {
            nextType = "SGST";
            nextRate = "9";
        } else if (hasCGST && hasSGST) {
            nextType = "IGST";
            nextRate = "18";
        }

        const taxableAmount = getTaxableAmount(form.products, form.freightAndForwardingCharges);
        const pctVal = parseNumericValue(nextRate);
        const calcAmount = taxableAmount > 0 && pctVal > 0 ? toFormNumber(Number(((taxableAmount * pctVal) / 100).toFixed(2))) : "0";

        const newRow: BillTaxDetail = {
            taxType: nextType,
            taxPercentage: nextRate,
            taxAmount: calcAmount
        };

        const taxDetails = [...currentTaxes, newRow];
        setForm((current) => {
            const updated = { ...current, taxDetails };
            return { ...updated, ...recalc(updated, { autoRoundOff: true }) };
        });
    };

    const removeTax = (index: number) => {
        const taxDetails = (form.taxDetails || []).filter((_, row) => row !== index);
        setForm((current) => {
            const updated = { ...current, taxDetails };
            return { ...updated, ...recalc(updated, { autoRoundOff: true }) };
        });
    };

    const applyAutoRoundOff = () => {
        setForm((current) => {
            const gross = (current.products || []).reduce((s, p) => s + parseNumericValue(p.quantity) * parseNumericValue(p.price), 0);
            const tax = (current.taxDetails || []).reduce((s, t) => s + parseNumericValue(t.taxAmount), 0);
            const freight = parseNumericValue(current.freightAndForwardingCharges);
            const autoRound = calculateAutoRoundOff(gross, tax, freight);
            const updated = { ...current, roundOff: autoRound };
            return { ...updated, ...recalc(updated, { autoRoundOff: false }) };
        });
    };

    const applyCompanySelection = (company: Company) => {
        setForm((current) => ({
            ...current,
            vendorName: company.name,
            vendorGst: company.gst || "",
            vendorAddress: company.address || "",
            vendorPhone: company.phoneNumbers || ""
        }));
        setShowCompanySuggestions(false);
    };

    const setFormNumericField = (field: "freightAndForwardingCharges" | "roundOff", value: string, allowNegative = false) => {
        if (!isValidNumericInput(value, allowNegative)) return;
        setForm((current) => {
            const next = {
                ...current,
                [field]: value,
                ...(field === "freightAndForwardingCharges"
                    ? {
                        taxDetails: recalculateTaxDetails(
                            current.taxDetails,
                            getTaxableAmount(current.products, value),
                        ),
                    }
                    : {}),
            };
            const isRoundOffManual = field === "roundOff";
            return { ...next, ...recalc(next, { autoRoundOff: !isRoundOffManual }) };
        });
    };

    const onFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
        const files = event.target.files;
        if (!files || files.length === 0) return;
        setError("");

        try {
            const newPhotos = [...(form.photos || [])];

            for (let i = 0; i < files.length; i++) {
                const file = files[i];
                const fileHash = await hashFile(file);

                if (bills.some((bill) => bill.fileHash === fileHash && bill.id !== editingId) ||
                    newPhotos.some((photo) => photo.hash === fileHash)) {
                    setError("One of the selected files has already been uploaded as a duplicate.");
                    continue;
                }

                const fileDataUrl = await readDataUrl(file);
                const photoObj = {
                    url: fileDataUrl,
                    publicId: "",
                    resourceType: (file.type.includes("pdf") ? "raw" : "image") as "raw" | "image",
                    name: file.name,
                    mimeType: file.type,
                    hash: fileHash
                };

                newPhotos.push(photoObj);
            }

            setForm((current) => {
                const next = { ...current, photos: newPhotos };
                return { ...next, ...recalc(next) };
            });
        } catch (fileErr: any) {
            setError(fileErr.message || "Failed to load files.");
        } finally {
            if (event.target) event.target.value = "";
        }
    };

    const handleScanAllPages = async () => {
        const photos = form.photos || [];
        if (photos.length === 0) {
            setError("Please upload at least one bill photo/page to scan.");
            return;
        }

        setScanning(true);
        setCurrentModel("");
        setScannedModel("");
        setScanProgress(photos.length > 1 ? `Starting multi-page scan (${photos.length} pages)...` : "Preparing image...");
        setError("");

        try {
            const urls = await Promise.all(
                photos.map(async (p) => {
                    if (p.url.startsWith("data:")) return p.url;
                    const response = await fetch(p.url);
                    if (!response.ok) throw new Error("Failed to load attached bill file for scanning.");
                    const blob = await response.blob();
                    return readDataUrl(blob);
                })
            );
            const parsed = await scanReceipt(urls, (phase, model) => {
                setScanProgress(phase);
                if (model) setCurrentModel(model);
            });

            if (parsed.modelUsed) {
                setScannedModel(parsed.modelUsed);
            }

            const billType = parsed.billType === "Unknown" ? normalizeBillType(form.billType) : normalizeBillType(parsed.billType);
            const company = billType === "Purchase" ? parsed.parentCompanyDetails : parsed.customerCompanyDetails;
            const parsedItems = parsed.items || [];
            const products = parsedItems.length > 0 ? parsedItems.map((item) => {
                const found = inventory.find((inv) => inv.name.toLowerCase() === String(item.name || "").toLowerCase());
                return {
                    name: item.name || "",
                    quantity: toFormNumber(item.quantity || 1),
                    unit: item.unit || found?.unit || "",
                    price: toFormNumber(item.price || 0),
                    hsn: item.hsn || found?.hsn || "",
                    category: item.category || found?.category || "Trade"
                };
            }) : form.products || [];

            setForm((current) => {
                const next = {
                    ...current,
                    billNumber: sanitizeBillNumber(parsed.billNumber) || current.billNumber,
                    vendorName: company?.name || current.vendorName,
                    vendorGst: company?.gst || "",
                    vendorAddress: company?.address || "",
                    vendorPhone: company?.phoneNumbers || "",
                    billType,
                    date: parsed.date || current.date,
                    products,
                    taxDetails: (parsed.taxDetails || []).map((tax) => ({
                        taxType: tax.taxType || "Tax",
                        taxPercentage: toFormNumber(tax.taxPercentage || 0),
                        taxAmount: toFormNumber(tax.taxAmount || 0)
                    })),
                    freightAndForwardingCharges: toFormNumber(parsed.freightAndForwardingCharges || 0),
                    roundOff: toFormNumber(parsed.roundOff || 0),
                    isScanned: true
                };
                return { ...next, ...recalc(next) };
            });

            setParsedCompanies({ parent: parsed.parentCompanyDetails, customer: parsed.customerCompanyDetails });
        } catch (scanError: any) {
            setError(scanError.message || "Failed to scan bill pages.");
        } finally {
            setScanning(false);
            setScanProgress("");
            setCurrentModel("");
        }
    };

    const updateTelegramJob = async (
        jobId: string,
        payload: { action: "attach_file" | "complete" | "reject" | "retry"; billId?: string; billNumber?: string }
    ) => {
        if (!activeOrg) throw new Error("Organization is not available.");
        const token = await auth.currentUser?.getIdToken();
        if (!token) throw new Error("Please sign in again.");
        const response = await fetch(`/api/telegram-bills/jobs/${encodeURIComponent(jobId)}`, {
            method: "PATCH",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${token}`
            },
            body: JSON.stringify({ orgId: activeOrg.orgId, ...payload })
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Unable to update Telegram bill job.");
        return data.job as TelegramBillJobRecord;
    };

    const openTelegramReview = async (job: TelegramBillJobRecord) => {
        setTelegramJobBusyId(job.id);
        setError("");
        try {
            let activeJob = job;
            if (!activeJob.photoPublicId) {
                activeJob = await updateTelegramJob(job.id, { action: "attach_file" });
                setTelegramJobs((current) => current.map((item) => (item.id === activeJob.id ? activeJob : item)));
            }

            const draft = activeJob.draft;
            const draftProducts = draft?.products?.length
                ? draft.products.map((item) => {
                    const found = inventory.find((inv) => inv.name.toLowerCase() === String(item.name || "").toLowerCase());
                    return {
                        name: item.name || "",
                        quantity: toFormNumber(item.quantity || 1),
                        unit: item.unit || found?.unit || "",
                        price: toFormNumber(item.price || 0),
                        hsn: item.hsn || found?.hsn || "",
                        category: item.category || found?.category || "Trade"
                    };
                })
                : [{ name: "", quantity: "", unit: "", price: "", hsn: "", category: "Trade" }];

            const draftTaxAmount = Number(draft?.taxAmount || 0);
            const draftGrossAmount = Number(draft?.grossAmount || 0);
            const taxDetails: BillTaxDetail[] = draft?.taxDetails?.length
                ? draft.taxDetails.map((tax) => ({
                    taxType: tax.taxType || "Tax",
                    taxPercentage: toFormNumber(tax.taxPercentage || 0),
                    taxAmount: toFormNumber(tax.taxAmount || 0)
                }))
                : draftTaxAmount > 0
                    ? [{
                        taxType: "Tax",
                        taxPercentage: draftGrossAmount > 0 ? toFormNumber(Number(((draftTaxAmount / draftGrossAmount) * 100).toFixed(2))) : "0",
                        taxAmount: toFormNumber(draftTaxAmount)
                    }]
                    : [];

            const photos = activeJob.photoUrl
                ? [{
                    url: activeJob.photoUrl,
                    publicId: activeJob.photoPublicId || "",
                    resourceType: (activeJob.photoResourceType || "raw") as "image" | "raw" | "video",
                    name: activeJob.fileName || "invoice.pdf",
                    mimeType: activeJob.mimeType || "application/pdf",
                    hash: activeJob.fileHash || ""
                }]
                : [];

            const nextForm: FormState = {
                ...emptyForm(),
                billNumber: sanitizeBillNumber(draft?.billNumber) || "",
                vendorName: draft?.vendorName || "",
                vendorGst: draft?.vendorGst || "",
                vendorAddress: draft?.vendorAddress || "",
                vendorPhone: draft?.vendorPhone || "",
                billType: normalizeBillType(draft?.billType || "Sale"),
                date: draft?.date || new Date().toISOString().split("T")[0],
                products: draftProducts,
                taxDetails,
                freightAndForwardingCharges: toFormNumber(draft?.freightAndForwardingCharges || ""),
                roundOff: toFormNumber(draft?.roundOff || ""),
                isScanned: true,
                photos
            };
            const totals = recalc(nextForm);

            setEditingId(null);
            setSelectedId(null);
            setReviewingJob(activeJob);
            setParsedCompanies(
                draft?.parentCompanyDetails || draft?.customerCompanyDetails
                    ? { parent: draft.parentCompanyDetails, customer: draft.customerCompanyDetails }
                    : null
            );
            setScannedModel(draft?.modelUsed || "");
            setForm({ ...nextForm, ...totals });
            setPreviewSrc(activeJob.photoUrl || "");
            setPreviewLabel(activeJob.fileName || "");
            setShowCompanySuggestions(false);
            setShowForm(true);
        } catch (reviewError: unknown) {
            setError(reviewError instanceof Error ? reviewError.message : "Failed to load Telegram bill for review.");
        } finally {
            setTelegramJobBusyId(null);
        }
    };

    const rejectTelegramJob = async (job: TelegramBillJobRecord) => {
        if (!window.confirm(`Reject Telegram invoice "${job.fileName}"?`)) return;
        setTelegramJobBusyId(job.id);
        setError("");
        try {
            await updateTelegramJob(job.id, { action: "reject" });
            setTelegramJobs((current) => current.filter((item) => item.id !== job.id));
            if (reviewingJob?.id === job.id) closeDetail();
        } catch (rejectError: unknown) {
            setError(rejectError instanceof Error ? rejectError.message : "Failed to reject Telegram invoice.");
        } finally {
            setTelegramJobBusyId(null);
        }
    };

    const retryTelegramJob = async (job: TelegramBillJobRecord) => {
        setTelegramJobBusyId(job.id);
        setError("");
        try {
            const updated = await updateTelegramJob(job.id, { action: "retry" });
            setTelegramJobs((current) => current.map((item) => (item.id === updated.id ? updated : item)));
        } catch (retryError: unknown) {
            setError(retryError instanceof Error ? retryError.message : "Failed to retry Telegram invoice.");
        } finally {
            setTelegramJobBusyId(null);
        }
    };

    const uploadPhotosIfNeeded = async (photos: any[]) => {
        const uploadedPhotos = [];
        for (const photo of photos) {
            if (photo.url && photo.url.startsWith("data:")) {
                // Compress image before uploading to reduce network payload and Cloudinary storage
                const compressedFile = await compressImageForUpload(photo.url);

                const response = await fetch("/api/upload", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        file: compressedFile,
                        fileName: photo.name,
                        mimeType: photo.mimeType
                    })
                });
                const data = await response.json();
                if (!response.ok || !data.success) throw new Error(data.error || "Failed to upload bill file.");
                uploadedPhotos.push({
                    url: data.url,
                    publicId: data.publicId,
                    resourceType: data.resourceType as "image" | "raw" | "video",
                    name: photo.name,
                    mimeType: photo.mimeType,
                    hash: photo.hash
                });
            } else {
                uploadedPhotos.push(photo);
            }
        }
        return uploadedPhotos;
    };

    const syncPaymentLedgerEntry = async ({
        companyId,
        billId,
        bill,
        previousBill,
        existingEntryId
    }: {
        companyId: string;
        billId: string;
        bill: BillItem;
        previousBill?: BillItem | null;
        existingEntryId?: string;
    }) => {
        if (!activeOrg) throw new Error("Organization is not available.");

        const previousLedgerType = previousBill?.billType === "Sale" ? "salesLedger" : "purchaseLedger";
        const nextLedgerType = bill.billType === "Sale" ? "salesLedger" : "purchaseLedger";
        const shouldHavePaymentEntry = bill.paymentStatus === "Paid";

        const paymentPayload: Omit<CompanyLedgerEntry, "id" | "createdAt" | "updatedAt"> = {
            entryKind: "payment",
            billId,
            billNumber: bill.billNumber,
            billType: bill.billType,
            date: bill.paidDate || bill.date,
            credit: bill.billType === "Sale" ? Number(bill.amount || 0) : 0,
            debit: bill.billType === "Purchase" ? Number(bill.amount || 0) : 0,
            amount: Number(bill.amount || 0),
            companyName: bill.vendorName,
            gateway: toLedgerGateway(bill.paidType),
            chequeNumber: bill.paidType === "Cheque" ? bill.chequeNumber || "" : "",
            note: bill.billType === "Sale" ? "Bill payment received" : "Bill payment given"
        };

        if (!shouldHavePaymentEntry) {
            if (existingEntryId) {
                const deleteResult = await deleteCompanyLedgerEntry(activeOrg.orgId, companyId, previousLedgerType, existingEntryId);
                if (deleteResult.error) throw new Error(deleteResult.error);
            }
            return "";
        }

        if (existingEntryId) {
            if (previousLedgerType === nextLedgerType) {
                const updateResult = await updateCompanyLedgerEntry(activeOrg.orgId, companyId, nextLedgerType, existingEntryId, paymentPayload);
                if (updateResult.error) throw new Error(updateResult.error);
                return existingEntryId;
            }

            const deleteResult = await deleteCompanyLedgerEntry(activeOrg.orgId, companyId, previousLedgerType, existingEntryId);
            if (deleteResult.error) throw new Error(deleteResult.error);
        }

        const addResult = await addCompanyLedgerEntry(activeOrg.orgId, companyId, nextLedgerType, paymentPayload);
        if (addResult.error) throw new Error(addResult.error);
        return addResult.id || "";
    };

    const saveBill = async (event: React.FormEvent) => {
        event.preventDefault();
        if (!activeOrg || !user) return;
        setBusy(true);
        setError("");

        try {
            const products = (form.products || []).map((product) => ({
                ...product,
                name: String(product.name || "").trim(),
                quantity: parseNumericValue(product.quantity),
                unit: String(product.unit || "").trim(),
                price: parseNumericValue(product.price),
                hsn: String(product.hsn || "").trim(),
                category: String(product.category || "Trade")
            })).filter((product) => product.name);

            if (!products.length) throw new Error("Add at least one product.");

            const normalizedBillNumber = sanitizeBillNumber(form.billNumber) || createBillNumber(bills);
            const duplicateBill = bills.find((bill) => sameBillNumber(bill.billNumber, normalizedBillNumber) && bill.id !== editingId);
            if (duplicateBill) {
                throw new Error(`Bill number ${normalizedBillNumber} already exists. Duplicate bill numbers are not allowed.`);
            }

            const uploadedPhotos = await uploadPhotosIfNeeded(form.photos || []);
            const primaryPhoto = uploadedPhotos[0] || {};
            const paymentStatus = form.paymentStatus === "Paid" ? "Paid" : "Unpaid";

            const payload: BillItem = {
                ...(form as BillItem),
                billNumber: normalizedBillNumber,
                billType: normalizeBillType(form.billType),
                products,
                taxDetails: (form.taxDetails || []).map((tax) => ({
                    taxType: String(tax.taxType || "Tax"),
                    taxPercentage: parseNumericValue(tax.taxPercentage),
                    taxAmount: parseNumericValue(tax.taxAmount)
                })),
                ...recalc({ ...form, products }),
                amount: Number(form.amount || recalc({ ...form, products }).amount),
                paymentStatus,
                paidDate: paymentStatus === "Paid" ? String(form.paidDate || "") : "",
                paidType: paymentStatus === "Paid" ? (form.paidType || "NEFT/IMPS") : "",
                chequeNumber: paymentStatus === "Paid" && form.paidType === "Cheque" ? String(form.chequeNumber || "") : "",
                photoUrl: primaryPhoto.url || "",
                photoPublicId: primaryPhoto.publicId || "",
                photoResourceType: primaryPhoto.resourceType || "image",
                fileName: primaryPhoto.name || "",
                fileMimeType: primaryPhoto.mimeType || "",
                fileHash: primaryPhoto.hash || "",
                photos: uploadedPhotos
            };

            if (editingId) {
                const previous = bills.find((bill) => bill.id === editingId);
                if (!previous) throw new Error("Bill not found for update.");

                const inventoryResult = await reconcileInventoryForBillUpdate(activeOrg.orgId, previous, payload, user.uid);
                if (inventoryResult.error) throw new Error(inventoryResult.error);

                // Resolve companyId based on the new vendorName and details
                const companyResult = await ensureCompanyProfile(activeOrg.orgId, {
                    name: payload.vendorName || "Unknown Company",
                    gst: payload.vendorGst || "",
                    address: payload.vendorAddress || "",
                    phoneNumbers: payload.vendorPhone || "",
                    createdBy: user.uid
                });
                if (companyResult.error) throw new Error(companyResult.error);
                payload.companyId = companyResult.id || "";

                const companyChanged = previous.companyId !== payload.companyId;
                const prevLedgerType = previous.billType === "Sale" ? "salesLedger" : "purchaseLedger";
                const nextLedgerType = payload.billType === "Sale" ? "salesLedger" : "purchaseLedger";

                const ledgerPayload: Omit<CompanyLedgerEntry, "id" | "createdAt" | "updatedAt"> = {
                    entryKind: "bill",
                    billId: previous.id || editingId,
                    billNumber: payload.billNumber,
                    billType: payload.billType,
                    date: payload.date,
                    credit: payload.billType === "Purchase" ? Number(payload.amount || 0) : 0,
                    debit: payload.billType === "Sale" ? Number(payload.amount || 0) : 0,
                    amount: Number(payload.amount || 0),
                    companyName: payload.vendorName,
                    billImageUrl: payload.photoUrl,
                    billImagePublicId: payload.photoPublicId,
                    billImageResourceType: payload.photoResourceType
                };

                if (companyChanged) {
                    // Delete from old company
                    if (previous.companyId && previous.ledgerEntryId) {
                        await deleteCompanyLedgerEntry(activeOrg.orgId, previous.companyId, prevLedgerType, previous.ledgerEntryId);
                    }
                    if (previous.companyId && previous.paymentLedgerEntryId) {
                        await deleteCompanyLedgerEntry(activeOrg.orgId, previous.companyId, prevLedgerType, previous.paymentLedgerEntryId);
                    }
                    // Create in new company
                    const addLedger = await addCompanyLedgerEntry(activeOrg.orgId, payload.companyId, nextLedgerType, ledgerPayload);
                    if (addLedger.error) throw new Error(addLedger.error);
                    payload.ledgerEntryId = addLedger.id || "";

                    payload.paymentLedgerEntryId = await syncPaymentLedgerEntry({
                        companyId: payload.companyId,
                        billId: previous.id || editingId,
                        bill: payload
                    });
                } else {
                    // Normal update
                    if (previous.companyId && previous.ledgerEntryId) {
                        if (prevLedgerType === nextLedgerType) {
                            const ledgerResult = await updateCompanyLedgerEntry(activeOrg.orgId, previous.companyId, nextLedgerType, previous.ledgerEntryId, ledgerPayload);
                            if (ledgerResult.error) throw new Error(ledgerResult.error);
                        } else {
                            await deleteCompanyLedgerEntry(activeOrg.orgId, previous.companyId, prevLedgerType, previous.ledgerEntryId);
                            const addLedger = await addCompanyLedgerEntry(activeOrg.orgId, previous.companyId, nextLedgerType, ledgerPayload);
                            if (addLedger.error) throw new Error(addLedger.error);
                            payload.ledgerEntryId = addLedger.id || "";
                        }
                    }
                    if (previous.companyId) {
                        payload.paymentLedgerEntryId = await syncPaymentLedgerEntry({
                            companyId: previous.companyId,
                            billId: previous.id || editingId,
                            bill: payload,
                            previousBill: previous,
                            existingEntryId: previous.paymentLedgerEntryId
                        });
                    }
                }

                const updateResult = await updateBillItem(activeOrg.orgId, editingId, payload);
                if (updateResult.error) throw new Error(updateResult.error);
            } else {
                const companyResult = await ensureCompanyProfile(activeOrg.orgId, {
                    name: payload.vendorName || "Unknown Company",
                    gst: payload.vendorGst || "",
                    address: payload.vendorAddress || "",
                    phoneNumbers: payload.vendorPhone || "",
                    createdBy: user.uid
                });
                if (companyResult.error) throw new Error(companyResult.error);

                payload.companyId = companyResult.id || "";
                const addResult = await addBillItem(activeOrg.orgId, payload, user.uid);
                if (addResult.error) throw new Error(addResult.error);

                const ledgerType = payload.billType === "Sale" ? "salesLedger" : "purchaseLedger";
                const ledgerResult = await addCompanyLedgerEntry(activeOrg.orgId, companyResult.id || "", ledgerType, {
                    entryKind: "bill",
                    billId: addResult.id || "",
                    billNumber: payload.billNumber,
                    billType: payload.billType,
                    date: payload.date,
                    credit: payload.billType === "Purchase" ? Number(payload.amount || 0) : 0,
                    debit: payload.billType === "Sale" ? Number(payload.amount || 0) : 0,
                    amount: Number(payload.amount || 0),
                    companyName: payload.vendorName,
                    billImageUrl: payload.photoUrl,
                    billImagePublicId: payload.photoPublicId,
                    billImageResourceType: payload.photoResourceType
                });
                if (ledgerResult.error) throw new Error(ledgerResult.error);

                payload.paymentLedgerEntryId = await syncPaymentLedgerEntry({
                    companyId: companyResult.id || "",
                    billId: addResult.id || "",
                    bill: payload
                });

                await updateBillItem(activeOrg.orgId, addResult.id || "", {
                    companyId: companyResult.id || "",
                    ledgerEntryId: ledgerResult.id || "",
                    paymentLedgerEntryId: payload.paymentLedgerEntryId || ""
                });
                const inventoryResult = await syncInventoryFromBill(activeOrg.orgId, payload, user.uid);
                if (inventoryResult.error) throw new Error(inventoryResult.error);

                if (reviewingJob) {
                    const completedJobId = reviewingJob.id;
                    try {
                        await updateTelegramJob(completedJobId, {
                            action: "complete",
                            billId: addResult.id || "",
                            billNumber: payload.billNumber
                        });
                    } catch (completeErr) {
                        console.error("Failed to mark Telegram bill job complete:", completeErr);
                    }
                    setTelegramJobs((current) => current.filter((item) => item.id !== completedJobId));
                }
            }

            closeDetail();
        } catch (saveError: any) {
            setError(saveError.message || "Failed to save bill.");
        } finally {
            setBusy(false);
        }
    };

    const removeBill = async (bill: BillItem) => {
        if (!activeOrg || !user) return;
        if (!window.confirm(`Delete ${bill.billNumber}?`)) return;

        try {
            const inventoryResult = await reconcileInventoryForBillUpdate(activeOrg.orgId, bill, { ...bill, products: [] }, user.uid);
            if (inventoryResult.error) throw new Error(inventoryResult.error);

            if (bill.companyId && bill.ledgerEntryId) {
                const ledgerType = bill.billType === "Sale" ? "salesLedger" : "purchaseLedger";
                const ledgerResult = await deleteCompanyLedgerEntry(activeOrg.orgId, bill.companyId, ledgerType, bill.ledgerEntryId);
                if (ledgerResult.error) throw new Error(ledgerResult.error);
            }

            if (bill.companyId && bill.paymentLedgerEntryId) {
                const ledgerType = bill.billType === "Sale" ? "salesLedger" : "purchaseLedger";
                const paymentDeleteResult = await deleteCompanyLedgerEntry(activeOrg.orgId, bill.companyId, ledgerType, bill.paymentLedgerEntryId);
                if (paymentDeleteResult.error) throw new Error(paymentDeleteResult.error);
            }

            if (bill.companyId && bill.billType === "Sale" && bill.id) {
                const receiptCleanupResult = await removeBillFromCompanyReceipts(activeOrg.orgId, bill.companyId, bill.id);
                if (receiptCleanupResult.error) throw new Error(receiptCleanupResult.error);
            }

            const deleteResult = await deleteBillItem(activeOrg.orgId, bill.id as string);
            if (deleteResult.error) throw new Error(deleteResult.error);
            closeDetail();
        } catch (deleteError: any) {
            setError(deleteError.message || "Failed to delete bill.");
        }
    };

    return (
        <div className="bills-page-shell">
            <header className="dashboard-header flex-between bills-page-header" style={{ marginTop: 0 }}>
                <div>
                    <p className="section-kicker">Bills Workspace</p>
                    <div className="bills-page-title-row">
                        <h1 className="dashboard-title">Bills & Receipts</h1>
                        <button
                            type="button"
                            className={`btn-primary bills-page-mobile-action ${hideMobileAddButton ? "is-hidden" : ""}`}
                            aria-label="Add bill"
                            title="Add bill"
                            onClick={openNew}
                        >
                            <Plus size={24} />
                        </button>
                    </div>
                    <p className="dashboard-subtitle">Track sales and purchases with cleaner list, detail, and payment flows.</p>
                </div>
                <button className="btn-primary bills-page-desktop-action" onClick={openNew}><Plus size={18} style={{ marginRight: "8px" }} /> Add Bill</button>
            </header>

            {error && <div className="error-banner" style={{ marginBottom: "16px" }}>{error}</div>}

            {showListPanel ? (
                <div style={{ display: "grid", gap: "18px" }}>
                    <div className="grid-dashboard bills-entry-summary" style={{ marginTop: 0 }}>
                        <div className="glass-panel stat-card">
                            <span className="stat-title">Purchase Bills</span>
                            <span className="stat-value">{purchaseCount}</span>
                            <div className="stat-foot">Total purchase entries</div>
                        </div>
                        <div className="glass-panel stat-card">
                            <span className="stat-title">Sales Bills</span>
                            <span className="stat-value">{saleCount}</span>
                            <div className="stat-foot">Total sales entries</div>
                        </div>
                    </div>

                    {(telegramJobsLoading || telegramJobs.length > 0) && (
                        <section className="glass-panel" style={{ padding: "18px", display: "grid", gap: "12px" }}>
                            <div className="section-header-row" style={{ gap: "10px", flexWrap: "wrap" }}>
                                <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                                    <Send size={18} color="#229ED9" />
                                    <div>
                                        <h2 style={{ fontSize: "1rem", margin: 0 }}>Pending Telegram Bills ({telegramJobs.length})</h2>
                                        <p style={{ margin: "2px 0 0", fontSize: "0.8rem", opacity: 0.68 }}>
                                            Review parsed invoices from Telegram before adding them to Bills & Inventory.
                                        </p>
                                    </div>
                                </div>
                                <button type="button" className="btn-secondary" onClick={() => loadTelegramJobs()} disabled={telegramJobsLoading} style={{ padding: "7px 12px", fontSize: "0.82rem" }}>
                                    <RefreshCw size={14} style={{ marginRight: "6px" }} />
                                    {telegramJobsLoading ? "Refreshing..." : "Refresh"}
                                </button>
                            </div>

                            {telegramJobs.length === 0 ? (
                                <div style={{ fontSize: "0.85rem", opacity: 0.7 }}>Checking for pending Telegram bills...</div>
                            ) : (
                                <div style={{ display: "grid", gap: "10px" }}>
                                    {telegramJobs.map((job) => {
                                        const isBusy = telegramJobBusyId === job.id;
                                        const warnings = formatReviewWarnings(job.reviewReason);
                                        const isReady = job.status === "needs_review";
                                        const isFailed = job.status === "failed";
                                        const statusLabel = isReady
                                            ? "Needs Review"
                                            : isFailed
                                                ? "Failed"
                                                : job.status === "processing"
                                                    ? "Processing"
                                                    : "Queued";
                                        const statusStyle = isReady
                                            ? { background: "rgba(37, 99, 235, 0.12)", color: "#2563eb" }
                                            : isFailed
                                                ? { background: "rgba(220, 38, 38, 0.12)", color: "#dc2626" }
                                                : { background: "rgba(245, 158, 11, 0.14)", color: "#b45309" };

                                        return (
                                            <div key={job.id} className="list-row-card" style={{ alignItems: "flex-start", gap: "14px", flexWrap: "wrap" }}>
                                                <div style={{ flex: "1 1 260px", display: "grid", gap: "4px" }}>
                                                    <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                                        <span style={{ fontWeight: 700 }}>{job.draft?.billNumber || job.fileName}</span>
                                                        <span className="status-pill" style={statusStyle}>{statusLabel}</span>
                                                        {job.draft?.amount ? (
                                                            <span style={{ fontWeight: 700, fontSize: "0.88rem" }}>{formatCurrencyINR(job.draft.amount)}</span>
                                                        ) : null}
                                                    </div>
                                                    <div style={{ fontSize: "0.84rem", opacity: 0.78 }}>
                                                        {job.draft?.vendorName ? `${job.draft.vendorName} • ` : ""}
                                                        {job.draft?.date ? `${job.draft.date} • ` : ""}
                                                        {job.fileName}
                                                    </div>
                                                    {isFailed && job.error && (
                                                        <div style={{ display: "flex", alignItems: "center", gap: "6px", color: "#dc2626", fontSize: "0.8rem" }}>
                                                            <AlertCircle size={14} /> {job.error}
                                                        </div>
                                                    )}
                                                    {isReady && warnings.length > 0 && (
                                                        <div style={{ fontSize: "0.78rem", opacity: 0.72 }}>
                                                            {warnings.join(" • ")}
                                                        </div>
                                                    )}
                                                </div>

                                                <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                                    {job.photoUrl && (
                                                        <a className="btn-secondary" href={job.photoUrl} target="_blank" rel="noreferrer" style={{ padding: "7px 11px", fontSize: "0.82rem" }}>
                                                            <FileText size={14} style={{ marginRight: "5px" }} /> Open PDF
                                                        </a>
                                                    )}
                                                    {isReady && (
                                                        <>
                                                            <button type="button" className="btn-secondary" onClick={() => retryTelegramJob(job)} disabled={isBusy} style={{ padding: "7px 11px", fontSize: "0.82rem" }}>
                                                                <RefreshCw size={13} style={{ marginRight: "5px" }} /> {isBusy ? "Parsing..." : "Re-parse"}
                                                            </button>
                                                            <button type="button" className="btn-primary" onClick={() => openTelegramReview(job)} disabled={isBusy} style={{ padding: "7px 12px", fontSize: "0.82rem" }}>
                                                                {isBusy ? "Loading..." : "Review & Approve"}
                                                            </button>
                                                        </>
                                                    )}
                                                    {isFailed && (
                                                        <button type="button" className="btn-primary" onClick={() => retryTelegramJob(job)} disabled={isBusy} style={{ padding: "7px 12px", fontSize: "0.82rem" }}>
                                                            {isBusy ? "Retrying..." : "Retry"}
                                                        </button>
                                                    )}
                                                    <button type="button" className="btn-secondary" onClick={() => rejectTelegramJob(job)} disabled={isBusy} style={{ padding: "7px 11px", fontSize: "0.82rem", color: "#dc2626" }}>
                                                        Reject
                                                    </button>
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>
                            )}
                        </section>
                    )}

                    <section className="glass-panel bills-list-section" style={{ padding: 0 }}>
                        <div className="bills-search-header" style={{ padding: "18px", borderBottom: "1px solid var(--border-color)", display: "grid", gap: "14px" }}>
                            <div className="bills-search-row">
                                <div className="search-box">
                                    <Search size={16} />
                                    <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search by bill number, company, or amount..." />
                                </div>
                                <button type="button" className="bills-mobile-filter-button" aria-label="Open bill filters and sorting" onClick={openMobileFilters}>
                                    <SlidersHorizontal size={18} />
                                </button>
                            </div>
                            <div className="bills-desktop-filter-controls">
                                <div className="workspace-toolbar">
                                    <div className="workspace-filter-pill">
                                        <Filter size={16} />
                                        {(["All", "Purchase", "Sale"] as BillFilter[]).map((option) => (
                                            <button
                                                key={option}
                                                type="button"
                                                className={`company-tab ${billFilter === option ? "active" : ""}`}
                                                onClick={() => setBillFilter(option)}
                                            >
                                                {option}
                                            </button>
                                        ))}
                                    </div>
                                    <div style={{ minWidth: "220px", width: "100%", maxWidth: "280px" }}>
                                        <label className="section-label">Sort By</label>
                                        <select className="input-field" value={billSort} onChange={(e) => setBillSort(e.target.value as BillSort)}>
                                            <option value="dateDesc">Date: Newest first</option>
                                            <option value="dateAsc">Date: Oldest first</option>
                                            <option value="billNumber">Bill Number</option>
                                            <option value="companyName">Company Name</option>
                                        </select>
                                    </div>
                                </div>

                                <div style={{ display: "flex", gap: "12px", alignItems: "flex-end", flexWrap: "wrap", borderTop: "1px solid var(--border-color)", paddingTop: "12px" }}>
                                    <div style={{ minWidth: "140px", flex: 1 }}>
                                        <label className="section-label">From Date</label>
                                        <input type="date" className="input-field" value={fromDate} onClick={openNativeDatePicker} onChange={(e) => setFromDate(e.target.value)} />
                                    </div>
                                    <div style={{ minWidth: "140px", flex: 1 }}>
                                        <label className="section-label">To Date</label>
                                        <input type="date" className="input-field" value={toDate} onClick={openNativeDatePicker} onChange={(e) => setToDate(e.target.value)} />
                                    </div>
                                    {(fromDate || toDate) && (
                                        <button type="button" className="btn-secondary" onClick={() => { setFromDate(""); setToDate(""); }} style={{ height: "38px" }}>Clear Dates</button>
                                    )}
                                </div>
                            </div>
                        </div>
                        <div className="bills-virtual-list">
                            {loading ? <div style={{ padding: "24px" }}>Loading bills...</div> : filtered.length === 0 ? <div style={{ padding: "24px", opacity: 0.7 }}>No bills found.</div> : (
                                <Virtuoso
                                    useWindowScroll
                                    data={filtered}
                                    overscan={400}
                                    itemContent={(_, bill) => (
                                        <button type="button" className="workspace-list-row" onClick={() => openSelected(bill.id || null)}>
                                            <div>
                                                <div style={{ fontWeight: 700 }}>{bill.billNumber || bill.id}</div>
                                                <div style={{ opacity: 0.76 }}>{bill.vendorName}</div>
                                                <div style={{ opacity: 0.62, fontSize: "0.86rem" }}>
                                                    {bill.date ? new Date(bill.date).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" }) : "No bill date"}
                                                </div>
                                            </div>
                                            <div style={{ textAlign: "right" }}>
                                                <div className="status-pill" style={{ background: bill.billType === "Sale" ? "rgba(22,163,74,.12)" : "rgba(220,38,38,.12)", color: bill.billType === "Sale" ? "#15803d" : "#dc2626" }}>{bill.billType}</div>
                                                <div style={{ marginTop: "8px", fontWeight: 700 }}>{formatCurrencyINR(bill.amount)}</div>
                                            </div>
                                        </button>
                                    )}
                                />
                            )}
                        </div>
                    </section>

                    {showMobileFilters && (
                        <div className="bills-mobile-filter-modal" role="dialog" aria-modal="true" aria-label="Filter and sort bills">
                            <button type="button" className="bills-mobile-filter-backdrop" aria-label="Close filters" onClick={() => setShowMobileFilters(false)} />
                            <div className="bills-mobile-filter-sheet">
                                <div className="bills-mobile-filter-handle" />
                                <div className="bills-mobile-filter-heading">
                                    <h2>Sort & Filter</h2>
                                    <button type="button" className="panel-icon-btn" aria-label="Close filters" onClick={() => setShowMobileFilters(false)}><X size={18} /></button>
                                </div>

                                <div className="bills-mobile-filter-group">
                                    <label className="section-label">Bill Type</label>
                                    <div className="workspace-filter-pill">
                                        <Filter size={16} />
                                        {(["All", "Purchase", "Sale"] as BillFilter[]).map((option) => (
                                            <button key={option} type="button" className={`company-tab ${pendingBillFilter === option ? "active" : ""}`} onClick={() => setPendingBillFilter(option)}>{option}</button>
                                        ))}
                                    </div>
                                </div>

                                <div className="bills-mobile-filter-group">
                                    <label className="section-label" htmlFor="mobile-bill-sort">Sort By</label>
                                    <select id="mobile-bill-sort" className="input-field" value={pendingBillSort} onChange={(e) => setPendingBillSort(e.target.value as BillSort)}>
                                        <option value="dateDesc">Date: Newest first</option>
                                        <option value="dateAsc">Date: Oldest first</option>
                                        <option value="billNumber">Bill Number</option>
                                        <option value="companyName">Company Name</option>
                                    </select>
                                </div>

                                <div className="bills-mobile-date-grid">
                                    <div>
                                        <label className="section-label">From Date</label>
                                        <input type="date" className="input-field" value={pendingFromDate} onClick={openNativeDatePicker} onChange={(e) => setPendingFromDate(e.target.value)} />
                                    </div>
                                    <div>
                                        <label className="section-label">To Date</label>
                                        <input type="date" className="input-field" value={pendingToDate} onClick={openNativeDatePicker} onChange={(e) => setPendingToDate(e.target.value)} />
                                    </div>
                                </div>

                                <div className="bills-mobile-filter-actions">
                                    <button type="button" className="btn-secondary" onClick={clearMobileFilters}>Clear</button>
                                    <button type="button" className="btn-primary" onClick={applyMobileFilters}>Apply</button>
                                </div>
                            </div>
                        </div>
                    )}
                </div>
            ) : (
                <section className="glass-panel workspace-detail-panel">
                    {showForm ? (
                        <form onSubmit={saveBill} style={{ display: "grid", gap: "16px" }}>
                            <div className="section-header-row">
                                <div>
                                    <p className="section-kicker">{editingId ? "Edit Bill" : reviewingJob ? "Telegram Bill Review" : "New Bill"}</p>
                                    <h2 className="section-title">{editingId ? form.billNumber || "Update bill" : reviewingJob ? (form.billNumber || reviewingJob.fileName) : "Add bill"}</h2>
                                </div>
                                <button type="button" className="panel-icon-btn" onClick={closeDetail}><X size={18} /></button>
                            </div>

                            {reviewingJob && (
                                <div style={{ padding: "12px 14px", borderRadius: "10px", background: "rgba(37, 99, 235, 0.08)", border: "1px solid rgba(37, 99, 235, 0.22)", fontSize: "0.84rem", display: "grid", gap: "6px" }}>
                                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", flexWrap: "wrap" }}>
                                        <strong>Imported from Telegram: {reviewingJob.fileName}</strong>
                                        <button type="button" className="btn-secondary" onClick={() => rejectTelegramJob(reviewingJob)} disabled={telegramJobBusyId === reviewingJob.id} style={{ padding: "5px 10px", fontSize: "0.78rem", color: "#dc2626" }}>
                                            Reject Draft
                                        </button>
                                    </div>
                                    {formatReviewWarnings(reviewingJob.reviewReason).length > 0 && (
                                        <div style={{ opacity: 0.85 }}>
                                            {formatReviewWarnings(reviewingJob.reviewReason).join(" • ")}
                                        </div>
                                    )}
                                    <div style={{ opacity: 0.72 }}>
                                        Verify all fields (or click Scan &amp; Auto-Fill above), then click <strong>Save Bill</strong> to approve and add to the database.
                                    </div>
                                </div>
                            )}

                            <div className="bill-section">
                                <div className="section-header-row" style={{ flexWrap: "wrap", gap: "10px" }}>
                                    <div>
                                        <h3 className="bill-section-title">Bill Photos / Pages</h3>
                                        <p style={{ fontSize: "0.8rem", color: "var(--text-muted)", marginTop: "2px" }}>
                                            Attach 1 or more pages for multi-page invoices, then click Scan.
                                        </p>
                                    </div>
                                    <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                                        <button type="button" className="btn-secondary" onClick={() => fileRef.current?.click()} disabled={scanning}>
                                            <Upload size={16} style={{ marginRight: "6px" }} /> {form.photos && form.photos.length > 0 ? "Add More Pages" : "Upload Photos / PDFs"}
                                        </button>
                                        {form.photos && form.photos.length > 0 && (
                                            <button
                                                type="button"
                                                className="btn-primary"
                                                style={{ display: "inline-flex", alignItems: "center", gap: "6px", background: "linear-gradient(135deg, #2563eb, #7c3aed)", color: "#fff", fontWeight: 600 }}
                                                onClick={handleScanAllPages}
                                                disabled={scanning}
                                            >
                                                <Sparkles size={16} />
                                                {scanning
                                                    ? (scanProgress || "Scanning Pages...")
                                                    : `Scan & Auto-Fill (${form.photos.length} ${form.photos.length === 1 ? "Page" : "Pages"})`}
                                            </button>
                                        )}
                                    </div>
                                </div>
                                {scanning && (
                                    <div style={{
                                        marginTop: "12px",
                                        padding: "12px 16px",
                                        background: "rgba(37, 99, 235, 0.08)",
                                        border: "1px solid rgba(37, 99, 235, 0.25)",
                                        borderRadius: "10px",
                                        fontSize: "0.875rem",
                                        display: "flex",
                                        flexDirection: "column",
                                        gap: "8px"
                                    }}>
                                        <div style={{ display: "flex", alignItems: "center", gap: "10px", color: "var(--primary-color)" }}>
                                            <div className="spinner-small" style={{ width: "16px", height: "16px", border: "2px solid var(--primary-color)", borderTopColor: "transparent", borderRadius: "50%", animation: "spin 0.8s linear infinite", flexShrink: 0 }} />
                                            <span style={{ fontWeight: 600 }}>{scanProgress || "Processing multi-page invoice..."}</span>
                                        </div>
                                        {currentModel && (
                                            <div style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "0.8rem", color: "var(--text-muted)", paddingLeft: "26px" }}>
                                                <Cpu size={14} style={{ color: "var(--primary-color)" }} />
                                                <span>Active Model:</span>
                                                <span style={{
                                                    padding: "2px 8px",
                                                    background: "rgba(37, 99, 235, 0.12)",
                                                    color: "var(--primary-color)",
                                                    borderRadius: "4px",
                                                    fontFamily: "monospace",
                                                    fontSize: "0.78rem",
                                                    fontWeight: 700,
                                                    border: "1px solid rgba(37, 99, 235, 0.2)"
                                                }}>
                                                    {currentModel}
                                                </span>
                                            </div>
                                        )}
                                    </div>
                                )}
                                {!scanning && scannedModel && (
                                    <div style={{
                                        marginTop: "12px",
                                        padding: "9px 14px",
                                        background: "rgba(16, 185, 129, 0.08)",
                                        border: "1px solid rgba(16, 185, 129, 0.25)",
                                        borderRadius: "8px",
                                        fontSize: "0.825rem",
                                        display: "flex",
                                        alignItems: "center",
                                        gap: "8px",
                                        color: "#059669"
                                    }}>
                                        <CheckCircle2 size={16} />
                                        <span style={{ fontWeight: 500 }}>Successfully extracted using model:</span>
                                        <span style={{
                                            padding: "2px 8px",
                                            background: "rgba(16, 185, 129, 0.15)",
                                            borderRadius: "4px",
                                            fontFamily: "monospace",
                                            fontSize: "0.78rem",
                                            fontWeight: 700,
                                            border: "1px solid rgba(16, 185, 129, 0.25)"
                                        }}>
                                            {scannedModel}
                                        </span>
                                    </div>
                                )}
                                <input ref={fileRef} type="file" multiple accept=".png,.jpg,.jpeg,.webp,.pdf,image/png,image/jpeg,image/webp,application/pdf" style={{ display: "none" }} onChange={onFile} />
                                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(130px, 1fr))", gap: "12px", marginTop: "14px" }}>
                                    {(form.photos || []).map((photo, index) => (
                                        <div key={index} style={{ position: "relative", border: "1px solid var(--border-color)", borderRadius: "8px", overflow: "hidden", aspectRatio: "1", background: "var(--hover-bg)" }}>
                                            <span style={{ position: "absolute", top: "6px", left: "6px", zIndex: 2, background: "rgba(15, 23, 42, 0.85)", color: "#fff", padding: "2px 7px", borderRadius: "4px", fontSize: "0.7rem", fontWeight: 700, backdropFilter: "blur(4px)", border: "1px solid rgba(255,255,255,0.2)" }}>
                                                Page {index + 1}
                                            </span>
                                            {photo.resourceType === "image" ? (
                                                <img src={photo.url} alt={`Bill page ${index + 1}`} style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                                            ) : (
                                                <div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", height: "100%", padding: "8px", textAlign: "center" }}>
                                                    <FileText size={26} style={{ marginBottom: "4px", color: "var(--primary-color)" }} />
                                                    <span style={{ fontSize: "0.75rem", textOverflow: "ellipsis", overflow: "hidden", whiteSpace: "nowrap", width: "100%", fontWeight: 500 }}>{photo.name || "PDF Document"}</span>
                                                </div>
                                            )}
                                            <button
                                                type="button"
                                                title="Remove page"
                                                style={{ position: "absolute", top: "6px", right: "6px", zIndex: 2, background: "rgba(220,38,38,0.9)", color: "#fff", border: "none", borderRadius: "50%", width: "22px", height: "22px", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", transition: "transform 0.15s" }}
                                                onClick={() => {
                                                    const photos = (form.photos || []).filter((_, i) => i !== index);
                                                    setForm((current) => ({ ...current, photos }));
                                                }}
                                            >
                                                <X size={12} />
                                            </button>
                                        </div>
                                    ))}
                                </div>
                                {(!form.photos || form.photos.length === 0) && (
                                    <div style={{ padding: "24px", border: "1px dashed var(--border-color)", borderRadius: "8px", textAlign: "center", opacity: 0.75, fontSize: "0.9rem", marginTop: "8px" }}>
                                        No pages attached yet. Click <strong>Upload Photos / PDFs</strong> to select multiple pages or images.
                                    </div>
                                )}
                            </div>

                            <div className="bill-section">
                                <h3 className="bill-section-title">Bill Details</h3>
                                <div className="form-grid-3">
                                    <div>
                                        <label className="section-label">Bill Number</label>
                                        <input className="input-field" value={form.billNumber || ""} onChange={(e) => setForm({ ...form, billNumber: e.target.value })} />
                                    </div>
                                    <div>
                                        <label className="section-label">Date</label>
                                        <input className="input-field" type="date" value={form.date || ""} onClick={openNativeDatePicker} onChange={(e) => setForm({ ...form, date: e.target.value })} />
                                    </div>
                                    <div>
                                        <label className="section-label">Type</label>
                                        <select className="input-field" value={normalizeBillType(form.billType)} onChange={(e) => {
                                            const billType = normalizeBillType(e.target.value);
                                            const next = { ...form, billType };
                                            if (parsedCompanies && !editingId) {
                                                const company = billType === "Purchase" ? parsedCompanies.parent : parsedCompanies.customer;
                                                setForm({
                                                    ...next,
                                                    vendorName: company?.name || next.vendorName,
                                                    vendorGst: company?.gst || "",
                                                    vendorAddress: company?.address || "",
                                                    vendorPhone: company?.phoneNumbers || ""
                                                });
                                                return;
                                            }
                                            setForm(next);
                                        }}>
                                            <option value="Purchase">Purchase</option>
                                            <option value="Sale">Sale</option>
                                        </select>
                                    </div>
                                </div>
                            </div>

                            <div className="bill-section">
                                <h3 className="bill-section-title">Company Details</h3>
                                <div className="form-grid-2">
                                    <div ref={companyDropdownRef} style={{ position: "relative" }}>
                                        <label className="section-label">Company Name</label>
                                        <input
                                            className="input-field"
                                            value={form.vendorName || ""}
                                            onChange={(e) => {
                                                setForm({ ...form, vendorName: e.target.value });
                                                setShowCompanySuggestions(true);
                                            }}
                                            onFocus={() => setShowCompanySuggestions(true)}
                                            required
                                        />
                                        {showCompanySuggestions && companySuggestions.length > 0 && (
                                            <div className="suggestion-dropdown">
                                                {companySuggestions.map((company) => (
                                                    <button key={company.id} type="button" className="suggestion-item" onClick={() => applyCompanySelection(company)}>
                                                        <span className="suggestion-title">{company.name}</span>
                                                        <span className="suggestion-meta">{company.gst || "No GST"} {company.address ? `• ${company.address}` : ""}</span>
                                                    </button>
                                                ))}
                                            </div>
                                        )}
                                    </div>
                                    <div>
                                        <label className="section-label">GST</label>
                                        <input className="input-field" value={form.vendorGst || ""} onChange={(e) => setForm({ ...form, vendorGst: e.target.value })} />
                                    </div>
                                </div>
                                <div className="form-grid-2" style={{ marginTop: "12px" }}>
                                    <div>
                                        <label className="section-label">Phone</label>
                                        <input className="input-field" value={form.vendorPhone || ""} onChange={(e) => setForm({ ...form, vendorPhone: e.target.value })} />
                                    </div>
                                    <div>
                                        <label className="section-label">Address</label>
                                        <input className="input-field" value={form.vendorAddress || ""} onChange={(e) => setForm({ ...form, vendorAddress: e.target.value })} />
                                    </div>
                                </div>
                            </div>

                            <div className="bill-section">
                                <h3 className="bill-section-title">Payment Status</h3>
                                <div className="form-grid-3">
                                    <div>
                                        <label className="section-label">Payment</label>
                                        <select
                                            className="input-field"
                                            value={form.paymentStatus || "Unpaid"}
                                            onChange={(e) => setForm((current) => ({
                                                ...current,
                                                paymentStatus: e.target.value as "Paid" | "Unpaid",
                                                paidDate: e.target.value === "Paid" ? current.paidDate || current.date || "" : "",
                                                paidType: e.target.value === "Paid" ? current.paidType || "NEFT/IMPS" : "",
                                                chequeNumber: e.target.value === "Paid" && current.paidType === "Cheque" ? current.chequeNumber || "" : ""
                                            }))}
                                        >
                                            <option value="Unpaid">Unpaid</option>
                                            <option value="Paid">Paid</option>
                                        </select>
                                    </div>
                                    {form.paymentStatus === "Paid" && (
                                        <>
                                            <div>
                                                <label className="section-label">Paid Date</label>
                                                <input className="input-field" type="date" value={form.paidDate || ""} onClick={openNativeDatePicker} onChange={(e) => setForm({ ...form, paidDate: e.target.value })} />
                                            </div>
                                            <div>
                                                <label className="section-label">Paid Type</label>
                                                <select className="input-field" value={form.paidType || "NEFT/IMPS"} onChange={(e) => setForm({ ...form, paidType: e.target.value as BillItem["paidType"], chequeNumber: e.target.value === "Cheque" ? form.chequeNumber || "" : "" })}>
                                                    <option value="NEFT/IMPS">NEFT / IMPS</option>
                                                    <option value="UPI">UPI</option>
                                                    <option value="Cash">Cash</option>
                                                    <option value="Cheque">Cheque</option>
                                                </select>
                                            </div>
                                        </>
                                    )}
                                </div>
                                {form.paymentStatus === "Paid" && form.paidType === "Cheque" && (
                                    <div style={{ marginTop: "12px" }}>
                                        <label className="section-label">Cheque Number</label>
                                        <input className="input-field" value={form.chequeNumber || ""} onChange={(e) => setForm({ ...form, chequeNumber: e.target.value })} />
                                    </div>
                                )}
                            </div>

                            <div className="bill-section">
                                <div className="section-header-row">
                                    <h3 className="bill-section-title">Products</h3>
                                </div>
                                <div style={{ display: "grid", gap: "10px" }}>
                                    {(form.products || []).map((product, index) => (
                                        <div key={index} className="compact-product-grid">
                                            <>
                                                <input className="input-field" placeholder="Product" list={`inventory-products-${index}`} value={product.name} onChange={(e) => setProduct(index, "name", e.target.value)} required />
                                                <datalist id={`inventory-products-${index}`}>
                                                    {inventory.map((item) => (
                                                        <option key={`${item.id || item.name}-${index}`} value={item.name}>
                                                            {item.hsn ? `${item.name} - ${item.hsn}` : item.name}
                                                        </option>
                                                    ))}
                                                </datalist>
                                            </>
                                            <input className="input-field" placeholder="HSN" value={product.hsn || ""} onChange={(e) => setProduct(index, "hsn", e.target.value)} required />
                                            <input
                                                className="input-field"
                                                inputMode="decimal"
                                                placeholder="Qty"
                                                value={toFormNumber(product.quantity)}
                                                onChange={(e) => {
                                                    if (!isValidNumericInput(e.target.value)) return;
                                                    setProduct(index, "quantity", e.target.value);
                                                }}
                                                required
                                            />
                                            <input className="input-field" placeholder="Unit" value={product.unit || ""} onChange={(e) => setProduct(index, "unit", e.target.value)} />
                                            <input
                                                className="input-field"
                                                inputMode="decimal"
                                                placeholder="Unit Price"
                                                value={toFormNumber(product.price)}
                                                onChange={(e) => {
                                                    if (!isValidNumericInput(e.target.value)) return;
                                                    setProduct(index, "price", e.target.value);
                                                }}
                                                required
                                            />
                                            <button
                                                type="button"
                                                className="panel-icon-btn"
                                                onClick={() => {
                                                    const products = (form.products || []).filter((_, row) => row !== index);
                                                    const updatedTaxDetails = recalculateTaxDetails(
                                                        form.taxDetails,
                                                        getTaxableAmount(products, form.freightAndForwardingCharges),
                                                    );
                                                    setForm((current) => {
                                                        const updated = { ...current, products, taxDetails: updatedTaxDetails };
                                                        return { ...updated, ...recalc(updated, { autoRoundOff: true }) };
                                                    });
                                                }}
                                            >
                                                <Trash2 size={16} />
                                            </button>
                                        </div>
                                    ))}
                                </div>
                                <div style={{ marginTop: "12px", display: "flex", justifyContent: "flex-end" }}>
                                    <button
                                        type="button"
                                        className="btn-secondary"
                                        onClick={() => {
                                            const products = [...(form.products || []), { name: "", quantity: "", unit: "", price: "", hsn: "", category: "Trade" }];
                                            setForm((current) => {
                                                const updated = { ...current, products };
                                                return { ...updated, ...recalc(updated, { autoRoundOff: true }) };
                                            });
                                        }}
                                    >
                                        Add Row
                                    </button>
                                </div>
                            </div>

                            <div className="bill-section">
                                <h3 className="bill-section-title">Taxes & Totals</h3>
                                {(form.taxDetails || []).map((tax, index) => (
                                    <div key={index} className="form-grid-4" style={{ marginBottom: "10px" }}>
                                        <select
                                            className="input-field"
                                            value={tax.taxType || "CGST"}
                                            onChange={(e) => setTaxType(index, e.target.value)}
                                        >
                                            <option value="CGST">CGST</option>
                                            <option value="SGST">SGST</option>
                                            <option value="IGST">IGST</option>
                                            <option value="UTGST">UTGST</option>
                                            <option value="Tax">Other Tax</option>
                                        </select>
                                        <input
                                            className="input-field"
                                            inputMode="decimal"
                                            placeholder="Tax %"
                                            value={toFormNumber(tax.taxPercentage)}
                                            onChange={(e) => setTaxPercentage(index, e.target.value)}
                                        />
                                        <input
                                            className="input-field"
                                            inputMode="decimal"
                                            placeholder="Tax amount"
                                            value={toFormNumber(tax.taxAmount)}
                                            onChange={(e) => setTaxAmount(index, e.target.value)}
                                        />
                                        <button type="button" className="panel-icon-btn" onClick={() => removeTax(index)}>
                                            <Trash2 size={16} />
                                        </button>
                                    </div>
                                ))}
                                <div style={{ display: "flex", gap: "10px", marginBottom: "12px" }}>
                                    <button type="button" className="btn-secondary" onClick={addTaxRow}>Add Tax</button>
                                </div>
                                <div className="form-grid-3">
                                    <div>
                                        <label className="section-label">Freight</label>
                                        <input className="input-field" inputMode="decimal" placeholder="0" value={toFormNumber(form.freightAndForwardingCharges)} onChange={(e) => setFormNumericField("freightAndForwardingCharges", e.target.value)} />
                                    </div>
                                    <div>
                                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                                            <label className="section-label">Round Off</label>
                                            <button
                                                type="button"
                                                style={{ fontSize: "0.75rem", color: "var(--primary-color)", background: "none", border: "none", cursor: "pointer", padding: "0 0 2px 0", fontWeight: 500 }}
                                                onClick={applyAutoRoundOff}
                                                title="Calculate exact round off"
                                            >
                                                Auto Round
                                            </button>
                                        </div>
                                        <div style={{ display: "grid", gridTemplateColumns: "120px minmax(0, 1fr)", gap: "8px" }}>
                                            <select
                                                className="input-field"
                                                value={getRoundOffSign(form.roundOff)}
                                                onChange={(e) => {
                                                    const sign = e.target.value as "positive" | "negative";
                                                    setForm((current) => {
                                                        const next = { ...current, roundOff: applyRoundOffSign(current.roundOff, sign) };
                                                        return { ...next, ...recalc(next) };
                                                    });
                                                }}
                                            >
                                                <option value="positive">Positive (+)</option>
                                                <option value="negative">Negative (-)</option>
                                            </select>
                                            <input
                                                className="input-field"
                                                inputMode="decimal"
                                                placeholder="0"
                                                value={toFormNumber(form.roundOff ? Math.abs(parseNumericValue(form.roundOff)) : "")}
                                                onChange={(e) => {
                                                    const sign = getRoundOffSign(form.roundOff);
                                                    const rawVal = e.target.value.replace(/^-/, "").trim();
                                                    if (!isValidNumericInput(rawVal)) return;
                                                    const signedVal = rawVal ? (sign === "negative" ? `-${rawVal}` : rawVal) : "";
                                                    setForm((current) => {
                                                        const next = { ...current, roundOff: signedVal };
                                                        return { ...next, ...recalc(next) };
                                                    });
                                                }}
                                            />
                                        </div>
                                    </div>
                                    <div>
                                        <label className="section-label">Total</label>
                                        <input className="input-field" value={formatCurrencyINR(form.amount)} disabled />
                                    </div>
                                </div>
                            </div>

                            <div style={{ display: "flex", gap: "12px", justifyContent: "flex-end" }}>
                                <button type="button" className="btn-secondary" onClick={closeDetail}>Cancel</button>
                                <button className="btn-primary" disabled={busy}>{busy ? "Saving..." : editingId ? "Update Bill" : "Save Bill"}</button>
                            </div>
                        </form>
                    ) : selected ? (
                        <div style={{ display: "grid", gap: "16px" }}>
                            <div className="section-header-row">
                                <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
                                    <button type="button" className="panel-icon-btn" onClick={closeDetail}><ArrowLeft size={18} /></button>
                                    <div>
                                        <p className="section-kicker">Selected Bill</p>
                                        <h2 className="section-title">{selected.billNumber}</h2>
                                        <p style={{ opacity: 0.72 }}>{selected.vendorName}</p>
                                    </div>
                                </div>
                                <div style={{ display: "flex", gap: "10px" }}>
                                    <button type="button" className="btn-secondary" onClick={() => openEdit(selected)}><Edit size={16} style={{ marginRight: "8px" }} /> Edit</button>
                                    <button type="button" className="btn-secondary" onClick={() => removeBill(selected)} style={{ color: "#dc2626" }}><Trash2 size={16} style={{ marginRight: "8px" }} /> Delete</button>
                                </div>
                            </div>

                            <div className="bill-section">
                                <div className="detail-pair-grid">
                                    <div><span className="detail-label">Type</span><strong>{selected.billType}</strong></div>
                                    <div><span className="detail-label">Date</span><strong>{selected.date}</strong></div>
                                    <div><span className="detail-label">Amount</span><strong>{formatCurrencyINR(selected.amount)}</strong></div>
                                    <div>
                                        <span className="detail-label">Bill Files</span>
                                        {selected.photos && selected.photos.length > 0 ? (
                                            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", marginTop: "4px" }}>
                                                {selected.photos.map((photo, i) => (
                                                    <a
                                                        key={i}
                                                        className="inline-link"
                                                        href={photo.url}
                                                        target="_blank"
                                                        rel="noreferrer"
                                                        style={{ display: "inline-flex", alignItems: "center", gap: "4px", padding: "4px 8px", background: "var(--hover-bg)", borderRadius: "6px", fontSize: "0.85rem" }}
                                                    >
                                                        <FileText size={14} /> File ${i + 1}
                                                    </a>
                                                ))}
                                            </div>
                                        ) : selected.photoPublicId ? (
                                            <a className="inline-link" href={getBillAssetUrl(selected)} target="_blank" rel="noreferrer">Open file</a>
                                        ) : (
                                            <strong>Not uploaded</strong>
                                        )}
                                    </div>
                                    <div><span className="detail-label">Payment</span><strong>{selected.paymentStatus || "Unpaid"}</strong></div>
                                    <div><span className="detail-label">Paid Date</span><strong>{selected.paidDate || "-"}</strong></div>
                                    <div><span className="detail-label">Paid Type</span><strong>{selected.paidType || "-"}</strong></div>
                                    <div><span className="detail-label">Cheque Number</span><strong>{selected.chequeNumber || "-"}</strong></div>
                                </div>
                            </div>

                            <div className="bill-section">
                                <h3 className="bill-section-title">Products</h3>
                                <div style={{ display: "grid", gap: "10px" }}>
                                    {(selected.products || []).map((product, index) => (
                                        <div key={`${product.name}-${index}`} className="list-row-card">
                                            <div>
                                                <div style={{ fontWeight: 700 }}>{product.name}</div>
                                                <div style={{ opacity: 0.72 }}>{product.hsn || "No HSN"} {product.unit ? `• ${product.unit}` : ""}</div>
                                            </div>
                                            <div style={{ textAlign: "right" }}>
                                                <div>{product.quantity} {product.unit || ""}</div>
                                                <div style={{ fontWeight: 700 }}>{formatCurrencyINR(product.price)}</div>
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            </div>
                        </div>
                    ) : (
                        <div className="empty-state-panel"><FileText size={28} /><h2>No bill selected</h2><p>Choose a bill from the list or add a new one.</p></div>
                    )}
                </section>
            )}
        </div>
    );
}
