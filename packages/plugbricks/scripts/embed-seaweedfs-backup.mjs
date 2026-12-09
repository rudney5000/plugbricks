// The backup and the restore of the example brick `seaweedfs` (D59, stage 6) are shell scripts that run in its image. A manifest holds a
// command as an array of strings, so each script is written once as a file, in scripts/seaweedfs-backup/, and put into the manifest here:
//   node scripts/embed-seaweedfs-backup.mjs          rewrites the two copies of the manifest
//   node scripts/embed-seaweedfs-backup.mjs --check  exits 1 when a manifest does not hold the scripts as they are
// test/seaweedfs-backup.test.ts runs the check, so a script and its manifest cannot differ.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
export const MANIFESTS = [here("../examples/seaweedfs/plugin.json"), here("../../create-plugbricks/bricks/seaweedfs/plugin.json")];

/** The script of one mode ("backup" or "restore"): the mode's name, what both share, then the mode's own part. */
export function script(mode) {
  const text = (name) => readFileSync(here(`./seaweedfs-backup/${name}.sh`), "utf8");
  return `mode=${mode}\n${text("common")}${text(mode)}`;
}

/** The command of a mode: sh runs the script, with the bucket (the consumer's name) as its first argument. */
export function command(mode) {
  return ["/bin/sh", "-c", script(mode), `bucket-${mode}`, "${consumer.name}"];
}

/** The manifest's text, with both commands as the scripts say. */
export function embedded(manifestText) {
  const manifest = JSON.parse(manifestText);
  const storage = manifest.provides["object-storage"];
  storage.backup = { exec: command("backup"), job: storage.backup?.job ?? jobEnv() };
  storage.restore = { exec: command("restore") };
  return JSON.stringify(manifest, null, 2) + "\n";
}

/** What a pod of the image needs to reach the service over the network, as the backup job gives it (D59, stage 5). */
function jobEnv() {
  return {
    env: {
      AWS_ENDPOINT_URL_S3: "http://${provider.host}:${provider.port}",
      AWS_ACCESS_KEY_ID: "${secrets.admin_access_key}",
      AWS_SECRET_ACCESS_KEY: "${secrets.admin_secret_key}",
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes("--check");
  let stale = false;
  for (const file of MANIFESTS) {
    const current = readFileSync(file, "utf8");
    const next = embedded(current);
    // Compared as data: prettier writes the same JSON on other lines.
    if (JSON.stringify(JSON.parse(current)) === JSON.stringify(JSON.parse(next))) continue;
    if (check) {
      console.error(`${file} does not hold the scripts of scripts/seaweedfs-backup/: run node scripts/embed-seaweedfs-backup.mjs`);
      stale = true;
    } else writeFileSync(file, next);
  }
  if (stale) process.exit(1);
}
