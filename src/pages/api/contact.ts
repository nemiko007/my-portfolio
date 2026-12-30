import type { APIRoute } from "astro";

export const prerender = false;

const MAX_BODY_BYTES = 16 * 1024; // 16 KB
const MAX_NAME_LENGTH = 100;
const MAX_EMAIL_LENGTH = 254;
const MAX_MESSAGE_LENGTH = 5000;
const BREVO_TIMEOUT_MS = 5000;

// Best-effort in-memory rate limiter per serverless instance.
// For strict global rate limiting across instances, back this with a shared store
// (e.g., Upstash Redis / Vercel KV) and/or Vercel Firewall + Turnstile.
const RATE_LIMIT_WINDOW_MS = 30 * 1000;
const HOURLY_WINDOW_MS = 60 * 60 * 1000;
const MAX_PER_HOUR = 5;
const MAX_RATE_LIMIT_ENTRIES = 1000;

interface RateLimitEntry {
    lastSubmission: number;
    hourlyTimestamps: number[];
}

const rateLimitStore = new Map<string, RateLimitEntry>();

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function containsControlChars(value: string): boolean {
    return /[\u0000-\u001F\u007F]/.test(value);
}

function isValidEmail(email: string): boolean {
    if (email.length === 0 || email.length > MAX_EMAIL_LENGTH) return false;
    if (containsControlChars(email)) return false;
    if (email.includes("..")) return false;
    const emailRegex = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
    if (!emailRegex.test(email)) return false;
    const [localPart, domainPart] = email.split("@");
    if (!localPart || !domainPart) return false;
    if (localPart.startsWith(".") || localPart.endsWith(".")) return false;
    if (domainPart.startsWith("-") || domainPart.endsWith("-")) return false;
    if (domainPart.startsWith(".") || domainPart.endsWith(".")) return false;
    return true;
}

function getClientIp(request: Request): string {
    const forwardedFor = request.headers.get("x-forwarded-for");
    if (forwardedFor) {
        const firstIp = forwardedFor.split(",")[0]?.trim();
        if (firstIp) return firstIp;
    }
    return request.headers.get("x-real-ip")?.trim() || "unknown";
}

function isRateLimited(ip: string, now: number): boolean {
    // Prevent unbounded memory growth
    if (rateLimitStore.size >= MAX_RATE_LIMIT_ENTRIES && !rateLimitStore.has(ip)) {
        for (const [key, entry] of rateLimitStore) {
            const recent = entry.hourlyTimestamps.filter(
                (ts) => now - ts < HOURLY_WINDOW_MS,
            );
            if (recent.length === 0) {
                rateLimitStore.delete(key);
            }
        }
        if (rateLimitStore.size >= MAX_RATE_LIMIT_ENTRIES) {
            const oldestKey = rateLimitStore.keys().next().value;
            if (oldestKey !== undefined) {
                rateLimitStore.delete(oldestKey);
            }
        }
    }

    const entry = rateLimitStore.get(ip);
    if (!entry) {
        rateLimitStore.set(ip, { lastSubmission: now, hourlyTimestamps: [now] });
        return false;
    }

    const recentTimestamps = entry.hourlyTimestamps.filter(
        (ts) => now - ts < HOURLY_WINDOW_MS,
    );

    if (now - entry.lastSubmission < RATE_LIMIT_WINDOW_MS) {
        entry.hourlyTimestamps = recentTimestamps;
        return true;
    }

    if (recentTimestamps.length >= MAX_PER_HOUR) {
        entry.hourlyTimestamps = recentTimestamps;
        return true;
    }

    recentTimestamps.push(now);
    entry.lastSubmission = now;
    entry.hourlyTimestamps = recentTimestamps;
    return false;
}

async function readBodyWithLimit(
    request: Request,
    maxBytes: number,
): Promise<string | null> {
    const contentLengthHeader = request.headers.get("content-length");
    if (contentLengthHeader) {
        const contentLength = Number(contentLengthHeader);
        if (!Number.isFinite(contentLength) || contentLength < 0 || contentLength > maxBytes) {
            return null;
        }
    }

    if (!request.body) {
        return "";
    }

    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
            await reader.cancel();
            return null;
        }
        chunks.push(value);
    }

    const combined = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
    }

    return new TextDecoder("utf-8", { fatal: false }).decode(combined);
}

export const POST: APIRoute = async ({ request, redirect }) => {
    // --- Environment Variable Validation ---
    const apiKey = import.meta.env.BREVO_API_KEY;
    const senderEmail = import.meta.env.EMAIL_USER;
    const receiverEmail = import.meta.env.EMAIL_TO;

    if (!apiKey || !senderEmail || !receiverEmail) {
        console.error(
            "CRITICAL: One or more environment variables are missing. Please check your .env file and restart the server.",
        );
        return redirect("/?contact=error#contact", 303);
    }

    // --- Content-Type Validation ---
    const contentType =
        request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ??
        "";
    if (contentType !== "application/x-www-form-urlencoded") {
        console.error("Rejected request with unsupported Content-Type.");
        return redirect("/?contact=error#contact", 303);
    }

    // --- Server-Side Rate Limiting ---
    const clientIp = getClientIp(request);
    if (isRateLimited(clientIp, Date.now())) {
        console.warn("Contact form request rate-limited.");
        return redirect("/?contact=error#contact", 303);
    }

    // --- Body Size Limit & Form Data Parsing ---
    const bodyText = await readBodyWithLimit(request, MAX_BODY_BYTES);
    if (bodyText === null) {
        console.error("Request body exceeded maximum allowed size.");
        return redirect("/?contact=error#contact", 303);
    }

    const formData = new URLSearchParams(bodyText);

    // --- Honeypot Check ---
    const honeypot = formData.get("website");
    if (honeypot && honeypot.trim().length > 0) {
        // Silently pretend success to avoid tipping off bots
        return redirect("/?contact=success#contact", 303);
    }

    const rawName = formData.get("name");
    const rawEmail = formData.get("email");
    const rawMessage = formData.get("message");

    const name = typeof rawName === "string" ? rawName.trim() : "";
    const email = typeof rawEmail === "string" ? rawEmail.trim() : "";
    const message = typeof rawMessage === "string" ? rawMessage.trim() : "";

    if (!name || !email || !message) {
        console.error("Form data is missing required fields.");
        return redirect("/?contact=error#contact", 303);
    }

    // --- Length & Format Validation ---
    if (
        name.length > MAX_NAME_LENGTH ||
        containsControlChars(name) ||
        message.length > MAX_MESSAGE_LENGTH
    ) {
        console.error("Form data failed length or character validation.");
        return redirect("/?contact=error#contact", 303);
    }

    if (!isValidEmail(email)) {
        console.error("Invalid email format.");
        return redirect("/?contact=error#contact", 303);
    }

    // --- HTML Escaping for Email Body ---
    const safeName = escapeHtml(name);
    const safeEmail = escapeHtml(email);
    const safeMessage = escapeHtml(message).replace(/\r?\n/g, "<br>");

    // --- Brevo API Call ---
    const brevoApiUrl = "https://api.brevo.com/v3/smtp/email";
    const emailData = {
        sender: {
            name: "My Portfolio Contact Form", // Use a static, safe name
            email: senderEmail,
        },
        to: [{ email: receiverEmail }],
        // replyTo is omitted for safety
        subject: "Message from Portfolio Contact Form", // Use a static, safe subject
        htmlContent: `
      <html><body>
        <h1>New message from your portfolio!</h1>
        <p>
          <strong>From:</strong> ${safeName}<br>
          <strong>Email (Reply to this address):</strong> ${safeEmail}
        </p>
        <hr>
        <p><strong>Message:</strong></p>
        <p>${safeMessage}</p>
      </body></html>
    `,
    };

    try {
        const response = await fetch(brevoApiUrl, {
            method: "POST",
            headers: {
                accept: "application/json",
                "api-key": apiKey,
                "content-type": "application/json",
            },
            body: JSON.stringify(emailData),
            signal: AbortSignal.timeout(BREVO_TIMEOUT_MS),
        });

        if (!response.ok) {
            const errorBody = await response.text().catch(() => "");
            console.error(
                `Brevo API Error: status=${response.status}, bodyLength=${errorBody.length}`,
            );
            throw new Error(
                `Brevo API responded with status ${response.status}`,
            );
        }

        return redirect("/?contact=success#contact", 303);
    } catch (error) {
        console.error("Failed to send email via Brevo:", error instanceof Error ? error.message : "Unknown error");
        return redirect("/?contact=error#contact", 303);
    }
};
