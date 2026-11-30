import { createHmac, randomBytes } from "node:crypto";
import { chmod, mkdir, open, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { telemetryIdentitySaltPath } from "./paths.js";

/** OTel attribute keys that identify a person or account. */
export const IDENTITY_ATTRIBUTE_KEYS: readonly string[] = [
  "user.email",
  "user.account_uuid",
  "user.id",
  "organization.id",
];

const IDENTITY_KEYS = new Set(IDENTITY_ATTRIBUTE_KEYS);
const SALT_BYTES = 32;

export function isIdentityAttributeKey(key: string): boolean {
  return IDENTITY_KEYS.has(key);
}

/** `hmac-sha256:<first 16 hex chars>` of `value` keyed with `salt`. */
export function hashIdentityValue(salt: Buffer, value: string): string {
  return `hmac-sha256:${createHmac("sha256", salt).update(value).digest("hex").slice(0, 16)}`;
}

/**
 * Read the per-repo salt at `.loopsync/telemetry/identity-salt`, or create it once with 32
 * random bytes and mode 0600. A salt of the wrong size is an error, never replaced silently.
 */
export async function loadIdentitySalt(repoRoot: string): Promise<Buffer> {
  const path = telemetryIdentitySaltPath(repoRoot);
  await mkdir(dirname(path), { recursive: true });
  try {
    const handle = await open(path, "wx", 0o600);
    try {
      const salt = randomBytes(SALT_BYTES);
      await handle.writeFile(salt);
      await handle.sync();
      await chmod(path, 0o600);
      return salt;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  // Another process may have created the file and not yet written it; wait briefly.
  let salt = await readFile(path);
  for (let tries = 0; salt.length === 0 && tries < 20; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    salt = await readFile(path);
  }
  if (salt.length !== SALT_BYTES) {
    throw new Error(`${path} must hold ${SALT_BYTES} bytes (got ${salt.length})`);
  }
  return salt;
}

function stringOf(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value ?? null);
}

function anyValueString(value: unknown): string {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const v = value as Record<string, unknown>;
    for (const field of ["stringValue", "intValue", "doubleValue", "boolValue", "bytesValue"]) {
      if (field in v) return stringOf(v[field]);
    }
  }
  return stringOf(value);
}

/**
 * Hash identity values in an OTLP JSON body. It walks every object, so resource, scope, data
 * point, log, span, event, link, and exemplar attributes are all covered. An OTLP KeyValue
 * `{ key, value }` with an identity key gets `value: { stringValue: "hmac-sha256:..." }`.
 * Returns the same reference when nothing changed.
 */
export function hashOtlpIdentity<T>(salt: Buffer, body: T): T {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) {
      let changed = false;
      const next = node.map((item) => {
        const out = walk(item);
        if (out !== item) changed = true;
        return out;
      });
      return changed ? next : node;
    }
    if (node === null || typeof node !== "object") return node;
    const obj = node as Record<string, unknown>;
    if (typeof obj.key === "string" && IDENTITY_KEYS.has(obj.key) && "value" in obj) {
      return { ...obj, value: { stringValue: hashIdentityValue(salt, anyValueString(obj.value)) } };
    }
    let copy: Record<string, unknown> | undefined;
    for (const [key, value] of Object.entries(obj)) {
      const out = walk(value);
      if (out !== value) {
        copy ??= { ...obj };
        copy[key] = out;
      }
    }
    return copy ?? obj;
  };
  return walk(body) as T;
}
