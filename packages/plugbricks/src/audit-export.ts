// The admin's audit log, sent to the company's collector (D64, stage 4). Every entry the admin writes to `.admin/audit.log` is also
// sent, as one OpenTelemetry log record over OTLP/HTTP (JSON), to `<observability.otlp.endpoint>/v1/logs`: the collector D58 already
// names for traces and metrics. The file stays the copy of record, and the export is best effort: a collector that does not answer
// loses that record from the collector, never from the file, and never stops an action. Each failure is said once, then again when the
// collector answers and fails once more.
import { withoutTrailingSlashes } from "./observability.js";

export interface AuditEntry {
  time: string;
  user: string;
  /** The identity provider's identifier of the person: stable, where a name or an address may change. */
  sub?: string;
  role: string;
  /** The value of the token that gave the role (a group, a role): where the right to act comes from. */
  grant?: string;
  action: string;
  brick: string;
  result: "Accepted" | "Success" | "Refused" | "Failed";
  details: string;
}

export interface AuditTarget {
  /** The collector's address as platform.json gives it. */
  endpoint: string;
  /** The platform's name: `service.namespace`, as the traces of D58 carry it. */
  platform: string;
}

type Attribute = { key: string; value: { stringValue: string } };
const text = (key: string, value: string): Attribute => ({ key, value: { stringValue: value } });

// The severity numbers of the OpenTelemetry log data model: INFO, WARN, ERROR.
const SEVERITY = { Accepted: [9, "INFO"], Success: [9, "INFO"], Refused: [13, "WARN"], Failed: [17, "ERROR"] } as const;

/** The OTLP/JSON request that carries these entries, one log record each. Pure: the tests read it. */
export function otlpLogs(entries: AuditEntry[], target: AuditTarget, version: string): object {
  return {
    resourceLogs: [
      {
        resource: {
          attributes: [
            text("service.name", "plugbricks-admin"),
            text("service.namespace", target.platform),
            text("service.version", version),
          ],
        },
        scopeLogs: [
          {
            scope: { name: "plugbricks.admin.audit" },
            logRecords: entries.map((e) => {
              const [number, name] = SEVERITY[e.result];
              // A string of nanoseconds, as OTLP/JSON writes a 64-bit integer.
              const nanos = `${BigInt(Date.parse(e.time)) * 1_000_000n}`;
              return {
                timeUnixNano: nanos,
                observedTimeUnixNano: nanos,
                severityNumber: number,
                severityText: name,
                body: { stringValue: `${e.result}: ${e.action}${e.brick ? ` ${e.brick}` : ""} by ${e.user}` },
                attributes: [
                  text("event.name", "plugbricks.admin.action"),
                  text("user.name", e.user),
                  ...(e.sub ? [text("enduser.id", e.sub)] : []),
                  text("enduser.role", e.role),
                  ...(e.grant ? [text("plugbricks.grant", e.grant)] : []),
                  text("plugbricks.action", e.action),
                  text("plugbricks.brick", e.brick),
                  text("plugbricks.result", e.result),
                  text("plugbricks.details", e.details),
                ],
              };
            }),
          },
        ],
      },
    ],
  };
}

export interface ExporterOptions {
  version: string;
  /** Said when a record could not be sent. */
  log?: (line: string) => void;
  /** For the tests. */
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** Sends the entries one after the other, in the order they were made, without ever making the caller wait. */
export class AuditExporter {
  private readonly url: string;
  private readonly target: AuditTarget;
  private readonly o: ExporterOptions;
  private tail: Promise<void> = Promise.resolve();
  private failing = false;

  // No parameter properties: kept plain like the other programs of the package.
  constructor(target: AuditTarget, o: ExporterOptions) {
    this.target = target;
    this.o = o;
    this.url = `${withoutTrailingSlashes(target.endpoint)}/v1/logs`;
  }

  /** Queues the entry. Never throws, never waits. */
  send(entry: AuditEntry): void {
    this.tail = this.tail.then(() => this.post(entry));
  }

  /** Resolves when everything queued so far has been tried. */
  flush(): Promise<void> {
    return this.tail;
  }

  private async post(entry: AuditEntry): Promise<void> {
    try {
      const res = await (this.o.fetch ?? fetch)(this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(otlpLogs([entry], this.target, this.o.version)),
        signal: AbortSignal.timeout(this.o.timeoutMs ?? 5000),
      });
      // Drained: a connection that is not read is not reused.
      await res.arrayBuffer().catch(() => undefined);
      if (!res.ok) throw new Error(`the collector answered ${res.status}`);
      this.failing = false;
    } catch (e) {
      const cause =
        e instanceof Error && e.cause instanceof Error ? ` (${(e.cause as NodeJS.ErrnoException).code ?? e.cause.message})` : "";
      if (!this.failing)
        this.o.log?.(
          `admin: cannot send the audit log to ${this.url}: ${e instanceof Error ? e.message : String(e)}${cause}; it stays in .admin/audit.log`,
        );
      this.failing = true;
    }
  }
}
