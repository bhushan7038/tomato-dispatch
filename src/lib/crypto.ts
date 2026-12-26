import type { JwtPayload, Role } from "../types";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(input: string): Uint8Array {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + "=".repeat(padLen);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    out[i / 2] = parseInt(hex.slice(i, i + 2), 16);
  }
  return out;
}

export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export async function hmacSha256(
  secret: string,
  message: string
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return new Uint8Array(sig);
}

export async function signJwt(
  subject: string,
  role: Role,
  secret: string,
  name?: string,
  ttlSeconds = 60 * 60 * 24
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "HS256", typ: "JWT" };
  const payload: JwtPayload = {
    sub: subject,
    role,
    ...(name ? { name } : {}),
    iat: now,
    exp: now + ttlSeconds
  };
  const headerB64 = bytesToBase64Url(encoder.encode(JSON.stringify(header)));
  const payloadB64 = bytesToBase64Url(encoder.encode(JSON.stringify(payload)));
  const signingInput = `${headerB64}.${payloadB64}`;
  const sigBytes = await hmacSha256(secret, signingInput);
  return `${signingInput}.${bytesToBase64Url(sigBytes)}`;
}

export async function verifyJwt(
  token: string,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000)
): Promise<JwtPayload | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts;
  if (!headerB64 || !payloadB64 || !sigB64) return null;

  try {
    const header = JSON.parse(decoder.decode(base64UrlToBytes(headerB64))) as {
      alg?: string;
    };
    if (header.alg !== "HS256") return null;

    const expectedSig = await hmacSha256(secret, `${headerB64}.${payloadB64}`);
    const actualSig = base64UrlToBytes(sigB64);
    if (!timingSafeEqualBytes(expectedSig, actualSig)) return null;

    const payload = JSON.parse(
      decoder.decode(base64UrlToBytes(payloadB64))
    ) as JwtPayload;
    if (!payload.sub || !payload.role || typeof payload.exp !== "number") {
      return null;
    }
    if (payload.exp <= nowSeconds) return null;
    return payload;
  } catch {
    return null;
  }
}

export async function computeWebhookSignature(
  secret: string,
  timestamp: number,
  rawBody: string
): Promise<string> {
  const sigBytes = await hmacSha256(secret, `${timestamp}.${rawBody}`);
  return `t=${timestamp},v1=${bytesToHex(sigBytes)}`;
}

export interface WebhookVerifyResult {
  ok: boolean;
  reason?: "MISSING_HEADER" | "MALFORMED_HEADER" | "TIMESTAMP_EXPIRED" | "INVALID_SIGNATURE";
  timestamp?: number;
}

export async function verifyWebhookSignature(
  header: string | undefined,
  rawBody: string,
  secret: string,
  toleranceSeconds = 300,
  nowSeconds = Math.floor(Date.now() / 1000)
): Promise<WebhookVerifyResult> {
  if (!header) return { ok: false, reason: "MISSING_HEADER" };

  let tStr: string | undefined;
  const v1Values: string[] = [];
  for (const part of header.split(",")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key === "t") tStr = val;
    if (key === "v1" && val) v1Values.push(val);
  }

  if (!tStr || !/^\d+$/.test(tStr) || v1Values.length === 0) {
    return { ok: false, reason: "MALFORMED_HEADER" };
  }

  const timestamp = Number(tStr);
  if (!Number.isSafeInteger(timestamp)) {
    return { ok: false, reason: "MALFORMED_HEADER" };
  }

  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    return { ok: false, reason: "TIMESTAMP_EXPIRED", timestamp };
  }

  const expected = await hmacSha256(secret, `${timestamp}.${rawBody}`);
  for (const candidate of v1Values) {
    const actual = hexToBytes(candidate);
    if (actual && timingSafeEqualBytes(expected, actual)) {
      return { ok: true, timestamp };
    }
  }

  return { ok: false, reason: "INVALID_SIGNATURE", timestamp };
}

export async function hashPassword(password: string, salt?: string): Promise<string> {
  const actualSalt = salt ?? bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
  const digest = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(`${actualSalt}:${password}`)
  );
  return `${actualSalt}:${bytesToHex(new Uint8Array(digest))}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const idx = stored.indexOf(":");
  if (idx === -1) return false;
  const salt = stored.slice(0, idx);
  const expected = await hashPassword(password, salt);
  return timingSafeEqualBytes(encoder.encode(expected), encoder.encode(stored));
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return bytesToHex(new Uint8Array(digest));
}

export function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}
