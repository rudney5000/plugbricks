// The audit log sent to a collector (D64, stage 4): the order, the time, and what is said when it fails. The records a collector gets
// from the admin are admin.test.ts's, and from a real collector e2e-admin-audit.test.ts.
import { describe, expect, it } from "vitest";
import { AuditExporter, otlpLogs, type AuditEntry } from "../src/audit-export.js";

const entry = (n: number, result: AuditEntry["result"] = "Success"): AuditEntry => ({
  time: new Date(Date.UTC(2026, 11, 8, 10, 0, n, 7)).toISOString(),
  user: "Ada (u-1)",
  sub: "u-1",
  role: "admin",
  action: "up",
  brick: "",
  result,
  details: `finished ${n}`,
});
const target = { endpoint: "https://c.example/otel//", platform: "demo" };

describe("the OTLP request of an audit entry", () => {
  it("carries the time in nanoseconds as a text, whatever the size of the number", () => {
    const body = otlpLogs([entry(3)], target, "1.2.3") as {
      resourceLogs: { scopeLogs: { logRecords: { timeUnixNano: string; observedTimeUnixNano: string }[] }[] }[];
    };
    const [record] = body.resourceLogs[0].scopeLogs[0].logRecords;
    expect(record.timeUnixNano).toBe(`${Date.UTC(2026, 11, 8, 10, 0, 3, 7)}000000`);
    expect(record.observedTimeUnixNano).toBe(record.timeUnixNano);
  });

  it("leaves out what the entry does not have: no identifier, no grant", () => {
    const e: AuditEntry = { ...entry(1) };
    delete e.sub;
    const body = JSON.stringify(otlpLogs([e], target, "1"));
    expect(body).not.toContain("enduser.id");
    expect(body).not.toContain("plugbricks.grant");
    expect(body).toContain("enduser.role");
  });
});

describe("the exporter", () => {
  it("sends one entry after the other, in the order they were made, even when the first is slow", async () => {
    const events: string[] = [];
    const f = (async (_url: string, init: RequestInit) => {
      const n = JSON.parse(init.body as string).resourceLogs[0].scopeLogs[0].logRecords[0].body.stringValue as string;
      events.push(`start ${n}`);
      await new Promise((r) => setTimeout(r, n.startsWith("Success: up") && events.length === 1 ? 60 : 1));
      events.push(`end ${n}`);
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const exporter = new AuditExporter(target, { version: "1", fetch: f });
    exporter.send(entry(1, "Accepted"));
    exporter.send(entry(2, "Success"));
    exporter.send(entry(3, "Failed"));
    await exporter.flush();
    expect(events).toEqual([
      "start Accepted: up by Ada (u-1)",
      "end Accepted: up by Ada (u-1)",
      "start Success: up by Ada (u-1)",
      "end Success: up by Ada (u-1)",
      "start Failed: up by Ada (u-1)",
      "end Failed: up by Ada (u-1)",
    ]);
  });

  it("sends to the address without its trailing slashes, and a failure never throws, nor stops the next", async () => {
    const urls: string[] = [];
    const said: string[] = [];
    let calls = 0;
    const f = (async (url: string) => {
      urls.push(url);
      if (++calls <= 2) throw new Error("fetch failed", { cause: Object.assign(new Error("x"), { code: "ENOTFOUND" }) });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const exporter = new AuditExporter(target, { version: "1", fetch: f, log: (l) => said.push(l) });
    exporter.send(entry(1));
    exporter.send(entry(2));
    exporter.send(entry(3));
    await exporter.flush();
    expect(urls).toEqual(["https://c.example/otel/v1/logs", "https://c.example/otel/v1/logs", "https://c.example/otel/v1/logs"]);
    // Said once for the two that failed in a row: the third, which went through, ends it.
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("ENOTFOUND");
    // A new failure after the collector was back is said again.
    exporter.send(entry(4));
    await exporter.flush();
    expect(said).toHaveLength(1);
    calls = 0;
    exporter.send(entry(5));
    await exporter.flush();
    expect(said).toHaveLength(2);
  });

  it("gives up on a collector that does not answer, after its time", async () => {
    const f = ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) =>
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
      )) as unknown as typeof fetch;
    const said: string[] = [];
    const exporter = new AuditExporter(target, { version: "1", fetch: f, timeoutMs: 30, log: (l) => said.push(l) });
    exporter.send(entry(1));
    await exporter.flush();
    expect(said).toHaveLength(1);
  });
});
