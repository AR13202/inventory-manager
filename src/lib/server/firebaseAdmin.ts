import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";

function required(name: string, fallbacks: string[] = []) {
  const value = process.env[name] || fallbacks.map((fallback) => process.env[fallback]).find(Boolean);
  if (!value) throw new Error(`Missing required server environment variable: ${name}`);
  return value;
}

function privateKey() {
  const value = required("FIREBASE_ADMIN_PRIVATE_KEY").trim();
  // Vercel accepts an escaped JSON value. Strip wrapping quotes if a value was
  // pasted from a JSON service-account file, then restore line breaks.
  return value.replace(/^(?:"|')|(?:"|')$/g, "").replace(/\\n/g, "\n");
}

function getAdminApp() {
  return getApps()[0] || initializeApp({
    credential: cert({
      projectId: required("NEXT_PUBLIC_projectId", [
        "NEXT_PUBLIC_FIREBASE_PROJECT_ID",
        "FIREBASE_PROJECT_ID",
      ]),
      clientEmail: required("FIREBASE_ADMIN_CLIENT_EMAIL"),
      privateKey: privateKey(),
    }),
  });
}

export const getAdminDb = () => getFirestore(getAdminApp());
export const getAdminAuth = () => getAuth(getAdminApp());

export async function requireBearerUser(request: Request) {
  const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!token) throw new Error("Authentication required.");
  return getAdminAuth().verifyIdToken(token);
}
