import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";

function required(name: string, fallbacks: string[] = []) {
  const value = process.env[name] || fallbacks.map((fallback) => process.env[fallback]).find(Boolean);
  if (!value) throw new Error(`Missing required server environment variable: ${name}`);
  return value;
}

const app = getApps()[0] || initializeApp({
  credential: cert({
    projectId: required("NEXT_PUBLIC_projectId", [
      "NEXT_PUBLIC_FIREBASE_PROJECT_ID",
      "FIREBASE_PROJECT_ID",
    ]),
    clientEmail: required("FIREBASE_ADMIN_CLIENT_EMAIL"),
    privateKey: required("FIREBASE_ADMIN_PRIVATE_KEY").replace(/\\n/g, "\n"),
  }),
});

export const adminAuth = getAuth(app);
export const adminDb = getFirestore(app);

export async function requireBearerUser(request: Request) {
  const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!token) throw new Error("Authentication required.");
  return adminAuth.verifyIdToken(token);
}
