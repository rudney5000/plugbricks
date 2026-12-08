// What the consumers of the mysql capability (D69) can and cannot do, checked from inside their containers, the same way on
// Docker Compose and on Kubernetes. The scripts use the variables the provider injects and never print a secret: only
// replies and the data the test itself wrote.
import { expect } from "vitest";

export type DataConsumer = "data-a" | "data-b";
/** Runs a shell script in one service of a consumer ("cli" has the mariadb client, "curl" has curl) and returns what it printed. */
export type DataExec = (consumer: DataConsumer, service: "cli" | "curl", script: string) => string;

// MYSQL_URL is mysql://user:password@host:port/database; the client takes the parts, the password from MYSQL_PWD.
const parts =
  'u="${MYSQL_URL#mysql://}"; user="${u%%:*}"; u="${u#*:}"; pass="${u%%@*}"; u="${u#*@}"; hp="${u%%/*}"; db="${u#*/}"; host="${hp%%:*}"; port="${hp#*:}"';
/** A statement as the consumer, on its own database unless `as` says another way of connecting. */
export const sql = (statement: string, options: { user?: string; pass?: string; database?: string; keepStatus?: boolean } = {}): string =>
  `${parts}; ${options.pass !== undefined ? `pass='${options.pass}'; ` : ""}` +
  `MYSQL_PWD="$pass" mariadb --skip-ssl-verify-server-cert -h"$host" -P"$port" -u"${options.user ?? "$user"}" -N -B ${options.database ?? '"$db"'} -e '${statement}' 2>&1${options.keepStatus ? "" : " || true"}`;

/** Each consumer writes a table and a row of its own. */
export function writeData(exec: DataExec): void {
  for (const c of ["data-a", "data-b"] as const) {
    expect(
      exec(
        c,
        "cli",
        sql(
          'CREATE TABLE IF NOT EXISTS greeting (v VARCHAR(100)); DELETE FROM greeting; INSERT INTO greeting SELECT CONCAT("hello from ", DATABASE())',
        ),
      ),
    ).toBe("");
  }
}

/** Both consumers still read what `writeData` wrote, with the credentials they were given. */
export function readData(exec: DataExec): void {
  for (const c of ["data-a", "data-b"] as const) {
    expect(exec(c, "cli", sql("SELECT v FROM greeting")), c).toBe(`hello from ${c}`);
  }
}

/** data-a reaches nothing of data-b, administers nothing, and the server asks for a password. `server` is the address of MariaDB. */
export function checkDataIsolation(exec: DataExec, server: string): void {
  const a = (script: string) => exec("data-a", "cli", script);
  expect(a(sql("SHOW DATABASES")).split("\n").sort(), "it sees its own database and the catalogue").toEqual([
    "data-a",
    "information_schema",
  ]);
  for (const [refused, pattern] of [
    ["SELECT v FROM `data-b`.greeting", /ERROR 1142|denied/],
    ['INSERT INTO `data-b`.greeting VALUES ("taken")', /ERROR 1142|denied/],
    ["SELECT user FROM mysql.global_priv", /ERROR 1142|denied/],
    ["CREATE DATABASE another", /ERROR 1044|denied/],
    ['CREATE USER another IDENTIFIED BY "x"', /ERROR 1227|denied/],
    ["GRANT ALL ON *.* TO `data-a`", /ERROR 1045|ERROR 1044|denied/],
    ['SELECT 1 INTO OUTFILE "/tmp/taken"', /ERROR 1045|denied/],
    ["SET GLOBAL general_log = 1", /ERROR 1227|denied|SUPER/],
  ] as const) {
    expect(a(sql(refused)), refused).toMatch(pattern);
  }
  // Its own password does not open another account, and no account opens without one.
  expect(a(sql("SELECT 1", { user: "root" })), "root with the consumer's password").toMatch(/ERROR 1045/);
  expect(a(sql("SELECT 1", { user: "data-b" })), "data-b with the consumer's password").toMatch(/ERROR 1045/);
  expect(a(`mariadb -h${server} -udata-a -N -B -e 'SELECT 1' 2>&1 || true`), "no password").toMatch(/ERROR (1045|2026)/);
  expect(a(`mariadb -h${server} -uroot -N -B -e 'SELECT 1' 2>&1 || true`), "root, no password").toMatch(/ERROR (1045|2026)/);
}
