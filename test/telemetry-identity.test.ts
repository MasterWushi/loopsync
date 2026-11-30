import { createHmac } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  IDENTITY_ATTRIBUTE_KEYS,
  hashIdentityValue,
  hashOtlpIdentity,
  loadIdentitySalt,
} from "../src/telemetry/identity.js";
import { telemetryIdentitySaltPath } from "../src/telemetry/paths.js";
import { makeTempDir, removeTempDir } from "./helpers.js";

describe("telemetry identity hashing", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir();
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  it("lists the four identity keys", () => {
    expect([...IDENTITY_ATTRIBUTE_KEYS].sort()).toEqual(
      ["organization.id", "user.account_uuid", "user.email", "user.id"]
    );
  });

  it("hashes to hmac-sha256:<16 hex> with the salt as key", () => {
    const salt = Buffer.alloc(32, 7);
    const expected = createHmac("sha256", salt).update("a@b.c").digest("hex").slice(0, 16);
    expect(hashIdentityValue(salt, "a@b.c")).toBe(`hmac-sha256:${expected}`);
    expect(hashIdentityValue(Buffer.alloc(32, 8), "a@b.c")).not.toBe(`hmac-sha256:${expected}`);
  });

  it("creates the salt once with mode 0600 and reuses it", async () => {
    const first = await loadIdentitySalt(dir);
    const path = telemetryIdentitySaltPath(dir);
    expect(first).toHaveLength(32);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const [a, b] = await Promise.all([loadIdentitySalt(dir), loadIdentitySalt(dir)]);
    expect(a).toEqual(first);
    expect(b).toEqual(first);
    expect(await readFile(path)).toEqual(first);
  });

  it("rejects a salt file of the wrong size", async () => {
    await loadIdentitySalt(dir);
    await writeFile(telemetryIdentitySaltPath(dir), "short");
    await expect(loadIdentitySalt(dir)).rejects.toThrow(/32 bytes/);
  });

  it("hashes only identity KeyValues anywhere in an OTLP body", () => {
    const salt = Buffer.alloc(32, 1);
    const body = {
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: "user.email", value: { stringValue: "a@b.c" } },
              { key: "service.name", value: { stringValue: "claude-code" } },
            ],
          },
          scopeSpans: [
            {
              spans: [
                {
                  attributes: [{ key: "organization.id", value: { stringValue: "org" } }],
                  events: [{ attributes: [{ key: "user.id", value: { intValue: "42" } }] }],
                },
              ],
            },
          ],
        },
      ],
    };
    const out = hashOtlpIdentity(salt, body);
    expect(out).not.toBe(body);
    const resource = out.resourceSpans[0]!.resource.attributes;
    expect(resource[0]).toEqual({ key: "user.email", value: { stringValue: hashIdentityValue(salt, "a@b.c") } });
    expect(resource[1]).toBe(body.resourceSpans[0]!.resource.attributes[1]);
    const span = out.resourceSpans[0]!.scopeSpans[0]!.spans[0]!;
    expect(span.attributes[0]!.value).toEqual({ stringValue: hashIdentityValue(salt, "org") });
    expect(span.events[0]!.attributes[0]!.value).toEqual({ stringValue: hashIdentityValue(salt, "42") });
    // The input is not changed.
    expect(body.resourceSpans[0]!.resource.attributes[0]!.value).toEqual({ stringValue: "a@b.c" });
  });

  it("returns the same reference when there is no identity attribute", () => {
    const body = { resourceLogs: [{ resource: { attributes: [{ key: "a", value: { stringValue: "b" } }] } }] };
    expect(hashOtlpIdentity(Buffer.alloc(32), body)).toBe(body);
  });
});
