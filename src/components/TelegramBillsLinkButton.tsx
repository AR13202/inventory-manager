"use client";

import { useState } from "react";
import { AlertCircle, CheckCircle2, Link2, Send } from "lucide-react";
import { auth } from "@/utils/firebase";

export default function TelegramBillsLinkButton() {
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState("");
  const [hasLink, setHasLink] = useState(false);

  const linkTelegram = async () => {
    const user = auth.currentUser;
    if (!user) return setMessage("Please sign in again before linking Telegram.");
    setLoading(true);
    setMessage("");
    try {
      const token = await user.getIdToken();
      const response = await fetch("/api/telegram-bills/link", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({}),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Unable to create the Telegram link.");
      window.open(data.url, "_blank", "noopener,noreferrer");
      setMessage("Telegram opened. Press Start in the bot to complete linking.");
      setHasLink(true);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Unable to create the Telegram link.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <section style={{ margin: "0 0 24px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "16px", padding: "14px 0", borderBottom: "1px solid var(--border-color)", flexWrap: "wrap" }}>
      <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
        <Send size={18} color="#229ED9" fill="#229ED9" />
        <div>
          <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
            <span style={{ fontWeight: 600, fontSize: ".92rem" }}>Telegram Bills Bot</span>
            <span style={{ fontSize: ".72rem", opacity: .55 }}>{hasLink ? "Link ready" : "Not linked"}</span>
          </div>
          <p style={{ margin: "2px 0 0", fontSize: ".8rem", opacity: .65 }}>Send invoices from Telegram.</p>
        </div>
      </div>
      <button type="button" className="btn-secondary" onClick={linkTelegram} disabled={loading} style={{ padding: "9px 13px", fontSize: ".84rem" }}>
        <Link2 size={15} style={{ marginRight: "7px" }} />{loading ? "Creating link..." : "Link Telegram"}
      </button>
      {message && <div style={{ flexBasis: "100%", display: "flex", alignItems: "center", gap: "7px", fontSize: ".8rem", color: message.startsWith("Telegram opened") ? "#16a34a" : "#dc2626" }}>{message.startsWith("Telegram opened") ? <CheckCircle2 size={15} /> : <AlertCircle size={15} />}{message}</div>}
    </section>
  );
}
