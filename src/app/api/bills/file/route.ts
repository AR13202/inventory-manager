import { NextRequest, NextResponse } from "next/server";
import { v2 as cloudinary } from "cloudinary";
import { telegramBillsConfig } from "@/lib/server/telegramBillsConfig";

const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
const apiKey = process.env.CLOUDINARY_API_KEY;
const apiSecret = process.env.CLOUDINARY_API_SECRET;

cloudinary.config({
    cloud_name: cloudName,
    api_key: apiKey,
    api_secret: apiSecret
});

export async function GET(request: NextRequest) {
    const publicId = request.nextUrl.searchParams.get("publicId");
    const resourceType = request.nextUrl.searchParams.get("resourceType") || "image";
    const telegramFolder = telegramBillsConfig.cloudinaryFolder().replace(/\/+$/, "");
    const allowedPrefixes = ["inventory_bills/", `${telegramFolder}/`];

    if (!publicId || publicId.includes("..") || !allowedPrefixes.some((prefix) => publicId.startsWith(prefix))) {
        return NextResponse.json({ error: "Invalid file reference." }, { status: 400 });
    }

    if (!cloudName || !apiKey || !apiSecret) {
        return NextResponse.json({ error: "Cloudinary is not configured." }, { status: 500 });
    }

    const signedUrl = resourceType === "raw"
        ? cloudinary.utils.private_download_url(publicId, "", {
            resource_type: "raw",
            type: "authenticated",
            attachment: false,
        })
        : cloudinary.url(publicId, {
            secure: true,
            sign_url: true,
            type: "authenticated",
            resource_type: resourceType as "image" | "raw" | "video",
            attachment: false
        });

    return NextResponse.redirect(signedUrl);
}
