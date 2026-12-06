// age encryption (https://age-encryption.org/v1) with Node alone, for X25519 recipients (D59, stage 5): what a pod of the
// cluster can run where the age program is not, with the very format the age program reads and writes. A file is
// encrypted for "age1…" public keys and decrypted with an "AGE-SECRET-KEY-1…" key, as age-keygen makes them; the
// passphrase (scrypt) and SSH recipients of age are not supported.
//
// The format: a text header (the version line, one "-> X25519" stanza per recipient that wraps a random 16-byte file key,
// and "---" with an HMAC of the header), then a 16-byte nonce, then the payload in chunks of 64 KiB, each sealed with
// ChaCha20-Poly1305 under a key derived from the file key and the nonce; the last chunk says it is the last. Files are
// read and written in chunks, never whole. This file imports nothing but Node's own modules, so that it runs as it is.
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { closeSync, openSync, readSync, writeSync } from "node:fs";

const VERSION = "age-encryption.org/v1";
const CHUNK = 64 * 1024;
const TAG = 16;
const X25519_INFO = "age-encryption.org/v1/X25519";

// ---------- Bech32 (BIP 173), as age writes its keys ----------

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GENERATOR[i];
  }
  return chk >>> 0;
}

const expand = (hrp: string) => [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];

/** Regroups bits: 8 to 5 for encoding, 5 to 8 (without padding) for decoding. */
function convert(data: number[], from: number, to: number, pad: boolean): number[] | undefined {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  const max = (1 << to) - 1;
  for (const v of data) {
    acc = (acc << from) | v;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >> bits) & max);
    }
  }
  if (pad) {
    if (bits > 0) out.push((acc << (to - bits)) & max);
  } else if (bits >= from || ((acc << (to - bits)) & max) !== 0) return undefined;
  return out;
}

export function bech32Encode(hrp: string, data: Buffer): string {
  const words = convert([...data], 8, 5, true)!;
  const chk = polymod([...expand(hrp), ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = [0, 1, 2, 3, 4, 5].map((i) => (chk >>> (5 * (5 - i))) & 31);
  return `${hrp}1${[...words, ...checksum].map((w) => CHARSET[w]).join("")}`;
}

/** The human-readable part and the bytes of a Bech32 string, or undefined when it is not one (any case, not mixed). */
export function bech32Decode(text: string): { hrp: string; data: Buffer } | undefined {
  if (text !== text.toLowerCase() && text !== text.toUpperCase()) return undefined;
  const s = text.toLowerCase();
  const sep = s.lastIndexOf("1");
  if (sep < 1 || sep + 7 > s.length) return undefined;
  const hrp = s.slice(0, sep);
  const words = [...s.slice(sep + 1)].map((c) => CHARSET.indexOf(c));
  if (words.some((w) => w < 0) || polymod([...expand(hrp), ...words]) !== 1) return undefined;
  const bytes = convert(words.slice(0, -6), 5, 8, false);
  return bytes ? { hrp, data: Buffer.from(bytes) } : undefined;
}

// ---------- keys ----------

// The DER prefixes of a raw X25519 key, for Node's KeyObjects (PKCS #8 and SPKI).
const PRIVATE_DER = Buffer.from("302e020100300506032b656e04220420", "hex");
const PUBLIC_DER = Buffer.from("302a300506032b656e032100", "hex");

const privateKey = (raw: Buffer) => createPrivateKey({ key: Buffer.concat([PRIVATE_DER, raw]), format: "der", type: "pkcs8" });
const publicKey = (raw: Buffer) => createPublicKey({ key: Buffer.concat([PUBLIC_DER, raw]), format: "der", type: "spki" });
const rawPublic = (key: ReturnType<typeof createPublicKey>) => key.export({ format: "der", type: "spki" }).subarray(PUBLIC_DER.length);

/** The 32 bytes of an "age1…" public key, or undefined. */
export function parseRecipient(recipient: string): Buffer | undefined {
  const d = bech32Decode(recipient);
  return d && d.hrp === "age" && d.data.length === 32 ? d.data : undefined;
}

/** The 32 bytes of an "AGE-SECRET-KEY-1…" key, or undefined. */
export function parseIdentity(identity: string): Buffer | undefined {
  const d = bech32Decode(identity);
  return d && d.hrp === "age-secret-key-" && d.data.length === 32 ? d.data : undefined;
}

/** The keys of an identity file, as age-keygen writes it: one per line, "#" comments and blank lines ignored. */
export function identitiesOf(text: string): Buffer[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => parseIdentity(l))
    .filter((k): k is Buffer => k !== undefined);
}

/** A new key pair, as age-keygen makes one: the public "age1…" and the secret "AGE-SECRET-KEY-1…". */
export function generateIdentity(): { recipient: string; identity: string } {
  const raw = randomBytes(32);
  const pub = rawPublic(createPublicKey(privateKey(raw)));
  return { recipient: bech32Encode("age", pub), identity: bech32Encode("age-secret-key-", raw).toUpperCase() };
}

// ---------- primitives ----------

const b64 = (b: Buffer) => b.toString("base64").replace(/=+$/, "");
const unb64 = (s: string) => {
  if (!/^[A-Za-z0-9+/]*$/.test(s)) throw new AgeError("the header holds something that is not base64");
  return Buffer.from(s, "base64");
};
const hkdf = (ikm: Buffer, salt: Buffer, info: string) => Buffer.from(hkdfSync("sha256", ikm, salt, info, 32));

function seal(key: Buffer, nonce: Buffer, plain: Buffer): Buffer {
  const c = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: TAG });
  return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
}

function open(key: Buffer, nonce: Buffer, sealed: Buffer): Buffer | undefined {
  if (sealed.length < TAG) return undefined;
  const d = createDecipheriv("chacha20-poly1305", key, nonce, { authTagLength: TAG });
  d.setAuthTag(sealed.subarray(sealed.length - TAG));
  try {
    return Buffer.concat([d.update(sealed.subarray(0, sealed.length - TAG)), d.final()]);
  } catch {
    return undefined;
  }
}

/** The nonce of chunk `n`: 11 bytes of counter, big-endian, and 1 when it is the last. */
function chunkNonce(n: number, last: boolean): Buffer {
  const nonce = Buffer.alloc(12);
  nonce.writeUIntBE(n, 5, 6);
  nonce[11] = last ? 1 : 0;
  return nonce;
}

export class AgeError extends Error {}

// ---------- files ----------

/** Reads up to `size` bytes, as many as there are. */
function readFully(fd: number, size: number): Buffer {
  const b = Buffer.alloc(size);
  let n = 0;
  while (n < size) {
    const r = readSync(fd, b, n, size - n, null);
    if (r === 0) break;
    n += r;
  }
  return b.subarray(0, n);
}

/** Encrypts `input` into `output` (created with mode 600) for every recipient. */
export function encryptFile(input: string, output: string, recipients: string[]): void {
  const keys = recipients.map((r) => {
    const k = parseRecipient(r);
    if (!k) throw new AgeError(`"${r}" is not an age public key (age1…)`);
    return k;
  });
  if (!keys.length) throw new AgeError("no recipient to encrypt for");
  const fileKey = randomBytes(16);
  const lines = [VERSION];
  for (const recipient of keys) {
    const { privateKey: eph, publicKey: ephPub } = generateKeyPairSync("x25519");
    const share = rawPublic(ephPub);
    const shared = diffieHellman({ privateKey: eph, publicKey: publicKey(recipient) });
    if (shared.every((b) => b === 0)) throw new AgeError("a recipient is a low-order point");
    const wrap = hkdf(shared, Buffer.concat([share, recipient]), X25519_INFO);
    lines.push(`-> X25519 ${b64(share)}`, b64(seal(wrap, Buffer.alloc(12), fileKey)));
  }
  const header = `${lines.join("\n")}\n---`;
  const mac = createHmac("sha256", hkdf(fileKey, Buffer.alloc(0), "header"))
    .update(header)
    .digest();
  const nonce = randomBytes(16);
  const payloadKey = hkdf(fileKey, nonce, "payload");
  const inFd = openSync(input, "r");
  const outFd = openSync(output, "w", 0o600);
  try {
    writeSync(outFd, Buffer.from(`${header} ${b64(mac)}\n`, "utf8"));
    writeSync(outFd, nonce);
    // One chunk read ahead: the last one is sealed as the last, a whole one included.
    let current = readFully(inFd, CHUNK);
    for (let n = 0; ; n++) {
      const next = current.length === CHUNK ? readFully(inFd, CHUNK) : Buffer.alloc(0);
      const last = next.length === 0;
      writeSync(outFd, seal(payloadKey, chunkNonce(n, last), current));
      if (last) break;
      current = next;
    }
  } finally {
    closeSync(inFd);
    closeSync(outFd);
  }
}

/** The header of an encrypted file: its stanzas, its MAC, and where the payload begins. */
function readHeader(fd: number): { stanzas: { type: string; args: string[]; body: Buffer }[]; macInput: string; mac: Buffer; end: number } {
  // A header is text, and short: read until the line that begins with "---".
  let text = "";
  let offset = 0;
  const piece = Buffer.alloc(4096);
  for (;;) {
    const r = readSync(fd, piece, 0, piece.length, offset);
    if (r === 0) throw new AgeError("the file ends before its header does: it is not an age file");
    text += piece.subarray(0, r).toString("latin1");
    offset += r;
    const at = text.indexOf("\n---");
    if (at >= 0 && text.indexOf("\n", at + 1) >= 0) break;
    if (text.length > 1 << 20) throw new AgeError("the header is too long: it is not an age file");
  }
  const lines = text.split("\n");
  if (lines[0] !== VERSION) throw new AgeError(`it does not begin with "${VERSION}": it is not an age file`);
  const stanzas: { type: string; args: string[]; body: Buffer }[] = [];
  let i = 1;
  let consumed = lines[0].length + 1;
  while (lines[i]?.startsWith("-> ")) {
    const [type, ...args] = lines[i].slice(3).split(" ");
    consumed += lines[i].length + 1;
    i++;
    // The body: base64 lines of 64 characters, the last one shorter.
    let body = "";
    for (;;) {
      const l = lines[i];
      if (l === undefined) throw new AgeError("the header is cut short");
      consumed += l.length + 1;
      i++;
      body += l;
      if (l.length < 64) break;
    }
    stanzas.push({ type, args, body: unb64(body) });
  }
  const macLine = lines[i];
  if (!macLine?.startsWith("--- ")) throw new AgeError("the header has no MAC line");
  const macInput = text.slice(0, consumed) + "---";
  return { stanzas, macInput, mac: unb64(macLine.slice(4)), end: consumed + macLine.length + 1 };
}

/** Decrypts `input` into `output` (created with mode 600) with one of the identities; a wrong key or a change is refused. */
export function decryptFile(input: string, output: string, identities: Buffer[]): void {
  const inFd = openSync(input, "r");
  let outFd: number | undefined;
  try {
    const h = readHeader(inFd);
    let fileKey: Buffer | undefined;
    for (const identity of identities) {
      const ours = rawPublic(createPublicKey(privateKey(identity)));
      for (const s of h.stanzas) {
        if (s.type !== "X25519" || s.args.length !== 1 || s.body.length !== 32) continue;
        const share = unb64(s.args[0]);
        if (share.length !== 32) continue;
        const shared = diffieHellman({ privateKey: privateKey(identity), publicKey: publicKey(share) });
        const key = open(hkdf(shared, Buffer.concat([share, ours]), X25519_INFO), Buffer.alloc(12), s.body);
        if (key?.length === 16) fileKey = key;
        if (fileKey) break;
      }
      if (fileKey) break;
    }
    if (!fileKey) throw new AgeError("no identity matched any of the recipients");
    const mac = createHmac("sha256", hkdf(fileKey, Buffer.alloc(0), "header"))
      .update(h.macInput, "latin1")
      .digest();
    if (mac.length !== h.mac.length || !timingSafeEqual(mac, h.mac)) throw new AgeError("the header was changed (its MAC differs)");
    const nonce = Buffer.alloc(16);
    if (readSync(inFd, nonce, 0, 16, h.end) !== 16) throw new AgeError("the file ends before its payload");
    const payloadKey = hkdf(fileKey, nonce, "payload");
    outFd = openSync(output, "w", 0o600);
    let position = h.end + 16;
    const size = CHUNK + TAG;
    let current = Buffer.alloc(size);
    let got = readSync(inFd, current, 0, size, position);
    position += got;
    for (let n = 0; ; n++) {
      const ahead = Buffer.alloc(size);
      const more = got === size ? readSync(inFd, ahead, 0, size, position) : 0;
      position += more;
      const last = more === 0;
      const plain = open(payloadKey, chunkNonce(n, last), current.subarray(0, got));
      if (!plain) throw new AgeError("the payload was changed, or cut short");
      if (!last && plain.length !== CHUNK) throw new AgeError("the payload is malformed");
      if (last && plain.length === 0 && n > 0) throw new AgeError("the payload ends with an empty chunk");
      writeSync(outFd, plain);
      if (last) break;
      current = ahead;
      got = more;
    }
  } finally {
    closeSync(inFd);
    if (outFd !== undefined) closeSync(outFd);
  }
}
