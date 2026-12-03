import { gcm } from "@noble/ciphers/aes";
import { sha1 } from "@noble/hashes/sha1";

export const IV_LENGTH_BYTES = 12;
export const KEY_LENGTH_BYTES = 16; // AES-128-GCM (matches Excalidraw ENCRYPTION_KEY_BITS = 128)

export interface DopameAesKey {
  readonly __dopameKey: true;
  readonly raw: Uint8Array;
  readonly k: string;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  const b64 =
    typeof btoa === "function"
      ? btoa(binary)
      : Buffer.from(bytes).toString("base64");
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function base64UrlToBytes(input: string): Uint8Array {
  const normalized = input
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(input.length + ((4 - (input.length % 4)) % 4), "=");
  if (typeof atob === "function") {
    const binary = atob(normalized);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  }
  return new Uint8Array(Buffer.from(normalized, "base64"));
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

export function toCleanUint8Array(
  input: ArrayBuffer | ArrayBufferView | Uint8Array,
): Uint8Array<ArrayBuffer> {
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input.slice(0));
  }
  const view = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  const copy = new Uint8Array(new ArrayBuffer(view.byteLength));
  copy.set(view);
  return copy;
}

export function toCleanArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const out = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(out).set(bytes);
  return out;
}

export function createIV(): Uint8Array<ArrayBuffer> {
  const arr = new Uint8Array(new ArrayBuffer(IV_LENGTH_BYTES));
  globalThis.crypto.getRandomValues(arr);
  return arr;
}

export function generateKeyBytes(): Uint8Array<ArrayBuffer> {
  const arr = new Uint8Array(new ArrayBuffer(KEY_LENGTH_BYTES));
  globalThis.crypto.getRandomValues(arr);
  return arr;
}

export async function generateEncryptionKey<
  T extends "string" | "cryptoKey" = "string",
>(returnAs?: T): Promise<T extends "cryptoKey" ? DopameAesKey : string> {
  const raw = generateKeyBytes();
  const k = bytesToBase64Url(raw);
  if (returnAs === "cryptoKey") {
    return { __dopameKey: true, raw, k } as T extends "cryptoKey"
      ? DopameAesKey
      : string;
  }
  return k as T extends "cryptoKey" ? DopameAesKey : string;
}

export function importKeyBytes(key: string | DopameAesKey): Uint8Array {
  const raw = typeof key === "string" ? base64UrlToBytes(key) : key.raw;
  if (raw.byteLength !== 16 && raw.byteLength !== 24 && raw.byteLength !== 32) {
    throw new Error(`Invalid AES-GCM key byte length: ${raw.byteLength}`);
  }
  return raw;
}

export async function encryptBytes(
  key: string | DopameAesKey,
  plaintext: Uint8Array,
  ivOverride?: Uint8Array<ArrayBuffer>,
): Promise<{ encryptedBuffer: ArrayBuffer; iv: Uint8Array<ArrayBuffer> }> {
  const rawKey = importKeyBytes(key);
  const iv = ivOverride ? toCleanUint8Array(ivOverride) : createIV();
  const cipher = gcm(rawKey, iv);
  const ciphertext = cipher.encrypt(plaintext);
  return {
    encryptedBuffer: toCleanArrayBuffer(ciphertext),
    iv,
  };
}

export async function decryptBytes(
  iv: Uint8Array | ArrayBuffer | ArrayBufferView,
  encrypted: Uint8Array | ArrayBuffer | ArrayBufferView,
  key: string | DopameAesKey,
): Promise<ArrayBuffer> {
  const rawKey = importKeyBytes(key);
  const cleanIv = toCleanUint8Array(iv);
  const cleanCipher = toCleanUint8Array(encrypted);
  const cipher = gcm(rawKey, cleanIv);
  const plaintext = cipher.decrypt(cleanCipher);
  return toCleanArrayBuffer(plaintext);
}

export function sha1Hex(data: Uint8Array | ArrayBuffer): string {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  return bytesToHex(sha1(bytes));
}
