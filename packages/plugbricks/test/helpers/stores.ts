// What the consumers of the cache and object-storage capabilities (D41) can and cannot do, checked from inside their
// containers, the same way on Docker Compose and on Kubernetes. The scripts use the variables the providers inject and
// never print a secret: only statuses, replies and the data the test itself wrote.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";

export type Consumer = "store-a" | "store-b";
/** Runs a shell script in one service of a consumer ("cli" has redis-cli, "curl" has curl) and returns what it printed. */
export type Exec = (consumer: Consumer, service: "cli" | "curl", script: string) => string;

const redis = (command: string) => `redis-cli -u "$REDIS_URL" --no-auth-warning ${command} 2>&1`;

/** The HTTP status of a request signed with the consumer's own key; the body stays in /tmp/body. */
const signed = (args: string) =>
  `curl -sS -m 10 -o /tmp/body -w '%{http_code}' --aws-sigv4 "aws:amz:$AWS_REGION:s3" ` +
  `--user "$AWS_ACCESS_KEY_ID:$AWS_SECRET_ACCESS_KEY" -H 'x-amz-content-sha256: UNSIGNED-PAYLOAD' ${args}`;
const object = (bucket: string) => `"$AWS_ENDPOINT_URL_S3/${bucket}/hello.txt"`;

/** Each consumer writes a key and an object of its own. */
export function writeStores(exec: Exec): void {
  for (const c of ["store-a", "store-b"] as const) {
    expect(exec(c, "cli", redis('SET "${REDIS_PREFIX}greeting" "hello from $REDIS_PREFIX"'))).toBe("OK");
    expect(exec(c, "curl", signed(`-X PUT --data-binary "object of $S3_BUCKET" ${object("$S3_BUCKET")}`))).toBe("200");
  }
}

/** Both consumers still read what `writeStores` wrote, with the credentials they were given. */
export function readStores(exec: Exec): void {
  for (const c of ["store-a", "store-b"] as const) {
    expect(exec(c, "cli", redis('GET "${REDIS_PREFIX}greeting"')), c).toBe(`hello from ${c}:`);
    expect(exec(c, "curl", `${signed(object("$S3_BUCKET"))}; echo; cat /tmp/body`), c).toBe(`200\nobject of ${c}`);
  }
}

/**
 * store-a reaches nothing of store-b, administers nothing, and nothing answers a request without credentials.
 * `server` is the address of the SeaweedFS container itself on the platform network: the service name on Compose, the
 * pod's IP on Kubernetes (its Service forwards the S3 port only, so it would hide what the container listens on).
 */
export function checkIsolation(exec: Exec, server: string): void {
  const a = (script: string) => exec("store-a", "cli", script);
  for (const refused of [
    "GET store-b:greeting",
    "SET store-b:greeting taken",
    "EVAL \"return redis.call('get','store-b:greeting')\" 0",
    "CONFIG GET requirepass",
    "FLUSHALL",
    "KEYS '*'",
    "ACL SETUSER store-a allkeys",
    "FT.CREATE theirs PREFIX 1 store-b: SCHEMA name TEXT",
  ]) {
    expect(a(redis(refused)), refused).toMatch(/NOPERM|ACL failure/);
  }
  expect(a("redis-cli -h redis-server ping 2>&1")).toContain("NOAUTH");

  const s3 = (args: string) => exec("store-a", "curl", signed(args));
  expect(s3(object("store-b"))).toBe("403");
  expect(s3(`-X PUT --data-binary taken ${object("store-b")}`)).toBe("403");
  expect(s3(`-X PUT -H 'x-amz-copy-source: /store-b/hello.txt' "$AWS_ENDPOINT_URL_S3/store-a/copied"`)).toBe("403");
  expect(s3(`-X PUT "$AWS_ENDPOINT_URL_S3/one-more-bucket"`)).toBe("403");
  // Nothing opens the bucket to a request without credentials.
  expect(s3(`-X PUT -H 'x-amz-acl: public-read-write' "$AWS_ENDPOINT_URL_S3/store-a?acl="`)).toBe("403");
  expect(exec("store-a", "curl", `curl -sS -m 10 -o /dev/null -w '%{http_code}' ${object("store-a")}`)).toBe("403");
  // The list of buckets holds its own only.
  expect(exec("store-a", "curl", `${signed('"$AWS_ENDPOINT_URL_S3/"')} >/dev/null; grep -o '<Name>[^<]*' /tmp/body`)).toBe("<Name>store-a");
  // The master, volume and filer servers, which ask for no key, listen inside the container only: connections to them
  // are refused (curl exit 7), while the S3 port of the same address answers.
  const connect = (port: number) =>
    exec("store-a", "curl", `curl -sS -m 5 -o /dev/null http://${server}:${port}/healthz 2>/dev/null; echo $?`);
  expect(connect(8333), "the S3 port, to prove the address is the server's").toBe("0");
  for (const port of [9333, 19333, 8080, 18080, 8888, 18888]) expect(connect(port), `${port}`).toBe("7");
}

/**
 * The backup and the restore of a bucket (D59, stage 6), checked from inside store-a's container with what a listing of 1000 hides and a URL
 * needs escaped: more than a page of objects, a name with a space, a plus, an ampersand and an accent, a name that starts and ends with a space, holds quotes and angle brackets, a 3 MB object with a content type,
 * an empty one. `backup` makes the backup of the platform and says where it is; `restore` restores store-a from it. Run after writeStores.
 */
export function checkBucketBackup(exec: Exec, run: { backup: () => string; restore: (folder: string) => void }): void {
  const sign =
    '--aws-sigv4 "aws:amz:$AWS_REGION:s3" --user "$AWS_ACCESS_KEY_ID:$AWS_SECRET_ACCESS_KEY" -H "x-amz-content-sha256: UNSIGNED-PAYLOAD"';
  const s3 = (script: string) =>
    exec("store-a", "curl", `put() { curl -sS --fail -m 30 -o /dev/null ${sign} "$@"; }; B="$AWS_ENDPOINT_URL_S3/$S3_BUCKET"; ${script}`);
  const picture = '"$B/pic%20ture%2B%26%C3%A9.png"';
  const odd = '"$B/%20lead%20%22quoted%22%20%26%20%3Cx%3E%20"';
  s3(
    'for i in $(seq 1 1010); do echo "n$i" | put -X PUT --data-binary @- "$B/many/o$i"; done; ' +
      `head -c 3000000 /dev/urandom > /tmp/big; put -X PUT -T /tmp/big -H "Content-Type: image/png" ${picture}; ` +
      `: > /tmp/empty; put -X PUT -T /tmp/empty "$B/empty"; echo odd | put -X PUT --data-binary @- ${odd}; echo ok`,
  );
  // What the bucket holds that matters here: the picture's type and bytes, an object past the first page, and the one writeStores made.
  const fingerprint = () =>
    s3(
      `curl -sS -o /tmp/pic -w "%{content_type}" ${sign} ${picture}; echo; sha256sum < /tmp/pic; ` +
        `curl -sS ${sign} "$B/many/o777"; echo; curl -sS ${sign} "$B/hello.txt"; echo; curl -sS ${sign} ${odd}`,
    );
  const before = fingerprint();
  expect(before).toContain("image/png");
  expect(before).toContain("n777");
  expect(before).toContain("object of store-a");
  expect(before.endsWith("\nodd"), "the name with spaces and quotes").toBe(true);

  const folder = run.backup();
  for (const c of ["store-a", "store-b"]) expect(existsSync(join(folder, `${c}.object-storage.backup`)), c).toBe(true);
  // The file is what the script says it is: a line per object, its bytes, and the end with the number of objects.
  const file = readFileSync(join(folder, "store-a.object-storage.backup"));
  expect(file.subarray(file.length - 9).toString()).toBe("end 1014\n");
  expect(file.includes("3000000 pic%20ture%2B%26%C3%A9.png image/png\n")).toBe(true);
  expect(file.includes("0 empty ")).toBe(true);

  // After the backup: an object gone, a stray one, one changed, the picture replaced.
  s3(
    'put -X DELETE "$B/many/o777"; echo stray | put -X PUT --data-binary @- "$B/stray"; echo changed | put -X PUT --data-binary @- "$B/hello.txt"; ' +
      `echo other | put -X PUT --data-binary @- -H "Content-Type: text/plain" ${picture}; echo ok`,
  );
  expect(fingerprint()).not.toBe(before);
  run.restore(folder);
  expect(fingerprint(), "the bucket is as it was").toBe(before);
  expect(s3(`curl -sS -o /dev/null -w "%{http_code}" ${sign} "$B/stray"`), "the stray object is gone").toBe("404");
  // store-b's bucket was not touched.
  expect(exec("store-b", "curl", `curl -sS ${sign} "$AWS_ENDPOINT_URL_S3/store-b/hello.txt"`)).toBe("object of store-b");
}
