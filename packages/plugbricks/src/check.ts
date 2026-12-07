// `plugbricks check` (D60): what a CI needs to know about a pull request, and nothing that runs. It reads the project, never
// starts, writes or asks anything: whether the project reads, whether the installed bricks are those of the lock and compose,
// whether the plan can be built (on Compose and on Kubernetes, and for each environment), what `doctor` knows from the files
// alone, and, with a base, what the change does to the clients of the router.
import { projectDeprecations } from "./deprecations.js";
import { staticChecks, type Check } from "./doctor.js";
import { environmentNames } from "./environment.js";
import { planProject } from "./plan.js";
import { platformStatus, PlugbricksError, readProject } from "./platform.js";
import { k8sPlacement } from "./runtime.js";
import { schemaDiff, type SchemaDiff } from "./schema-diff.js";

export interface CheckReport {
  /** No problem: warnings do not fail a check. */
  ok: boolean;
  checks: Check[];
  /** The changes to the schema the clients see, with a base. */
  schema?: SchemaDiff;
}

const said = (e: unknown): string => {
  if (e instanceof PlugbricksError) return e.issues.map((i) => i.message).join("; ");
  throw e;
};

/** Whether the plan can be built on both runtimes for the project as read, with what the first one that cannot says. */
function planProblem(root: string, environment?: string): string | undefined {
  try {
    const project = readProject(root, environment);
    const wrong: string[] = [];
    for (const [runtime, placement] of [
      ["Docker Compose", {}],
      ["Kubernetes", k8sPlacement(project)],
    ] as const) {
      try {
        planProject(project, placement);
      } catch (e) {
        wrong.push(`${runtime}: ${said(e)}`);
      }
    }
    return wrong.length ? wrong.join(" | ") : undefined;
  } catch (e) {
    return said(e);
  }
}

export function check(root: string, opts: { base?: string; allowBreaking?: boolean; now?: Date } = {}): CheckReport {
  const checks: Check[] = [];
  const done = (): CheckReport => ({ ok: !checks.some((c) => c.state === "problem"), checks });

  let project;
  try {
    project = readProject(root);
  } catch (e) {
    checks.push({ id: "project", state: "problem", detail: said(e), fix: "fix platform.json and platform.lock, or run plugbricks init" });
    return done();
  }
  const bricks = Object.keys(project.lock.bricks).length;
  checks.push({
    id: "project",
    state: "ok",
    detail: `platform "${project.platform.name}": ${bricks} brick(s), platform.json and platform.lock agree`,
  });

  const status = platformStatus(root);
  checks.push(
    status.problems.length
      ? {
          id: "bricks",
          state: "problem",
          detail: status.problems.map((i) => i.message).join("; "),
          fix: "bring the installed copies back to what the lock says (plugbricks remove, then add), or commit the lock that matches them",
        }
      : { id: "bricks", state: "ok", detail: "every installed brick is as the lock says, and the subgraphs compose" },
  );

  const plan = planProblem(root);
  checks.push(
    plan
      ? { id: "plan", state: "problem", detail: plan, fix: "up would fail the same way: fix what it says" }
      : {
          id: "plan",
          state: "ok",
          detail: "the plan builds on Docker Compose and on Kubernetes: every requirement has its provider, every name is free",
        },
  );

  const environments = environmentNames(root);
  if (environments.length) {
    const wrong = environments.flatMap((name) => {
      const p = planProblem(root, name);
      return p ? [`${name}: ${p}`] : [];
    });
    checks.push(
      wrong.length
        ? { id: "environments", state: "problem", detail: wrong.join(" | "), fix: "fix environments/<name>.json: --env would refuse it" }
        : { id: "environments", state: "ok", detail: `${environments.length} environment(s) read and plan: ${environments.join(", ")}` },
    );
  }

  checks.push(...staticChecks(project, opts.now));

  // What the contract will drop (D64): a warning, so that a CI sees it a minor version before the major removes it.
  const deprecated = projectDeprecations(root);
  if (deprecated.length)
    checks.push({
      id: "deprecations",
      state: "warning",
      detail: deprecated.map((i) => `${i.path}: ${i.message}`).join("; "),
      fix: "write what each one says instead: the next major version no longer reads it",
    });

  if (opts.base === undefined) {
    checks.push({
      id: "schema",
      state: "warning",
      detail: "the schema was not compared with anything: no --base",
      fix: "give the folder of the base branch's project (plugbricks check --base ../base) to see what the change breaks for the clients of the router",
    });
    return done();
  }
  let schema: SchemaDiff;
  try {
    schema = schemaDiff(root, opts.base);
  } catch (e) {
    checks.push({
      id: "schema",
      state: "problem",
      detail: said(e),
      fix: "--base must be the folder of a plugbricks project that composes",
    });
    return { ...done(), ok: false };
  }
  const total = `${schema.breaking} breaking, ${schema.dangerous} dangerous, ${schema.safe} safe`;
  if (schema.breaking > 0) {
    checks.push(
      opts.allowBreaking
        ? {
            id: "schema",
            state: "warning",
            detail: `${total}; breaking changes are allowed (--allow-breaking)`,
            fix: "tell the clients of the router before this ships",
          }
        : {
            id: "schema",
            state: "problem",
            detail: `${total}: ${schema.changes
              .filter((c) => c.criticality === "breaking")
              .map((c) => c.message)
              .join("; ")}`,
            fix: "keep what clients use, deprecate it first, or pass --allow-breaking when the break is meant",
          },
    );
  } else if (schema.dangerous > 0) {
    checks.push({
      id: "schema",
      state: "warning",
      detail: `${total}: ${schema.changes
        .filter((c) => c.criticality === "dangerous")
        .map((c) => c.message)
        .join("; ")}`,
      fix: "a client may behave differently: look at them",
    });
  } else {
    checks.push({ id: "schema", state: "ok", detail: schema.note ?? `${total}: no client breaks` });
  }
  return { ...done(), schema };
}
