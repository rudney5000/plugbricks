// age with Node alone (D59, stage 5): the format the age program reads and writes. These tests check it against itself and
// against the format's rules; e2e-compose-core checks it against the real age, both ways, where CI installs it.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { bech32Decode, bech32Encode, decryptFile, encryptFile, generateIdentity, identitiesOf, parseRecipient } from "../src/age.js";

const work = join(fileURLToPath(new URL("../", import.meta.url)), ".test-work/age");
const at = (name: string) => join(work, name);

beforeEach(() => {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
});

describe("keys", () => {
  it("reads and writes Bech32 as BIP 173 does, and refuses a wrong checksum or mixed case", () => {
    // BIP 173's own valid example.
    expect(bech32Decode("A12UEL5L")).toEqual({ hrp: "a", data: Buffer.alloc(0) });
    const data = randomBytes(32);
    const text = bech32Encode("age", data);
    expect(bech32Decode(text)).toEqual({ hrp: "age", data });
    expect(bech32Decode(text.slice(0, -1) + (text.endsWith("q") ? "p" : "q"))).toBeUndefined();
    expect(bech32Decode(text.slice(0, 5) + text.slice(5).toUpperCase())).toBeUndefined();
  });

  it("makes keys as age-keygen does, and reads an identity file with its comments", () => {
    const { recipient, identity } = generateIdentity();
    expect(recipient).toMatch(/^age1[02-9ac-hj-np-z]{58}$/);
    expect(identity).toMatch(/^AGE-SECRET-KEY-1[02-9AC-HJ-NP-Z]{58}$/);
    expect(parseRecipient(recipient)).toHaveLength(32);
    expect(identitiesOf(`# created: 2026-12-07\n# public key: ${recipient}\n${identity}\n\n`)).toHaveLength(1);
  });
});

describe("files", () => {
  const roundTrip = (plain: Buffer, recipients = 1) => {
    const keys = Array.from({ length: recipients }, () => generateIdentity());
    writeFileSync(at("plain"), plain);
    encryptFile(
      at("plain"),
      at("sealed"),
      keys.map((k) => k.recipient),
    );
    for (const k of keys) {
      decryptFile(at("sealed"), at("opened"), identitiesOf(k.identity));
      expect(readFileSync(at("opened")).equals(plain)).toBe(true);
    }
    return readFileSync(at("sealed"));
  };

  it("puts back what it sealed, of every size around a chunk, for each recipient", () => {
    for (const size of [0, 1, 65535, 65536, 65537, 3 * 65536, 200_000]) roundTrip(randomBytes(size));
    roundTrip(Buffer.from("PGDMP orders"), 3);
  });

  it("writes the format of age: its version, one X25519 stanza per recipient, a MAC, and nothing in clear", () => {
    const sealed = roundTrip(Buffer.from("PGDMP orders ".repeat(1000)), 2);
    const header = sealed.subarray(0, sealed.indexOf("\n---") + 48).toString("latin1");
    const lines = header.split("\n");
    expect(lines[0]).toBe("age-encryption.org/v1");
    expect(lines.filter((l) => /^-> X25519 [A-Za-z0-9+/]{43}$/.test(l))).toHaveLength(2);
    expect(lines.filter((l) => /^[A-Za-z0-9+/]{43}$/.test(l))).toHaveLength(2);
    expect(lines.find((l) => l.startsWith("--- "))).toMatch(/^--- [A-Za-z0-9+/]{43}$/);
    expect(sealed.includes(Buffer.from("PGDMP"))).toBe(false);
    // 13 000 bytes: one chunk, sealed with its 16-byte tag, after the header and the 16-byte nonce.
    expect(sealed.length).toBe(sealed.indexOf("\n---") + 1 + 48 + 16 + 13_000 + 16);
  });

  it("refuses another key, a changed header, a changed payload, and a payload cut short", () => {
    const { recipient, identity } = generateIdentity();
    writeFileSync(at("plain"), randomBytes(150_000));
    encryptFile(at("plain"), at("sealed"), [recipient]);
    const sealed = readFileSync(at("sealed"));
    const refused = (bytes: Buffer, keys = identitiesOf(identity)) => {
      writeFileSync(at("bad"), bytes);
      return () => decryptFile(at("bad"), at("opened"), keys);
    };
    expect(refused(sealed, identitiesOf(generateIdentity().identity))).toThrow("no identity matched");
    const header = Buffer.from(sealed);
    header[header.indexOf("--- ") + 6] ^= 1;
    expect(refused(header)).toThrow();
    const payload = Buffer.from(sealed);
    payload[payload.length - 100] ^= 1;
    expect(refused(payload)).toThrow("the payload was changed");
    expect(refused(sealed.subarray(0, sealed.length - (65536 + 16)))).toThrow("the payload was changed");
    expect(refused(Buffer.from("not an age file\n"))).toThrow("not an age file");
  });
});
