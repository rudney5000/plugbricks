// The contract (D64): what a project, a brick, a tool or a CI reads from plugbricks. Within a major version it only grows:
// the error codes, and for each published schema the paths it accepts, the fields it requires and the values of its enums.
// contract.json is that surface as last recorded. A change that adds to it is recorded with the change
// (PLUGBRICKS_UPDATE_CONTRACT=1); one that removes or requires something breaks the files and scripts written before, and is
// recorded only on purpose (PLUGBRICKS_UPDATE_CONTRACT=breaking), in a major version once plugbricks is 1.0.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEPRECATIONS, deprecatedFields, matchPointer, projectDeprecations } from "../src/deprecations.js";
import { additions, breakingChanges, currentSurface, type Surface } from "./helpers/contract.js";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const file = join(pkg, "contract.json");

describe("the contract (D64)", () => {
  it("only grows: nothing it accepted is refused, nothing optional becomes required, no error code is dropped", () => {
    const recorded = JSON.parse(readFileSync(file, "utf8")) as Surface;
    const current = currentSurface(pkg);
    const update = process.env.PLUGBRICKS_UPDATE_CONTRACT;
    const breaking = breakingChanges(recorded, current);
    const added = additions(recorded, current);
    if (update === "breaking" || (update === "1" && breaking.length === 0)) {
      writeFileSync(file, JSON.stringify(current, null, 2) + "\n");
      return;
    }
    expect(
      breaking,
      "a breaking change of the contract: see docs/guide/contract.md (PLUGBRICKS_UPDATE_CONTRACT=breaking records it)",
    ).toEqual([]);
    expect(added, "an addition to the contract: record it with PLUGBRICKS_UPDATE_CONTRACT=1").toEqual([]);
  });

  it("tells a removal and a new required field from an addition", () => {
    const was: Surface = {
      errorCodes: ["A", "B"],
      schemas: { "s.json": { paths: ["/a", "/a/x", "/e"], required: ["/a"], enums: { "/e": ['"one"', '"two"'] } } },
    };
    const now: Surface = {
      errorCodes: ["A", "C"],
      schemas: { "s.json": { paths: ["/a", "/a/x", "/e", "/n", "/n/y"], required: ["/a", "/a/x", "/n/y"], enums: { "/e": ['"one"'] } } },
    };
    expect(breakingChanges(was, now)).toEqual([
      "the error code B is gone",
      "s.json: /a/x is now required",
      's.json: /e no longer allows "two"',
    ]);
    expect(additions(was, now)).toEqual(["the error code C", "s.json: /n", "s.json: /n/y"]);
  });
});

describe("deprecations (D64)", () => {
  const list = [{ file: "platform.json" as const, path: "/bricks/*/old", since: "1.3.0", removedIn: "2.0.0", instead: "write new" }];

  it("names every place a pattern matches, and says what to write instead", () => {
    const doc = { bricks: { a: { old: 1 }, b: {}, "c/d": { old: 2 } } };
    expect(matchPointer(doc, "/bricks/*/old")).toEqual(["/bricks/a/old", "/bricks/c~1d/old"]);
    expect(deprecatedFields("platform.json", doc, "platform.json", list).map((i) => [i.code, i.path, i.message])).toEqual([
      ["DEPRECATED_FIELD", "platform.json#/bricks/a/old", "deprecated since 1.3.0, and removed in 2.0.0: write new"],
      ["DEPRECATED_FIELD", "platform.json#/bricks/c~1d/old", "deprecated since 1.3.0, and removed in 2.0.0: write new"],
    ]);
    expect(deprecatedFields("plugin.json", doc, "x", list)).toEqual([]);
  });

  it("is empty for now: nothing is deprecated, and a project gets no warning", () => {
    expect(DEPRECATIONS).toEqual([]);
    expect(projectDeprecations(pkg)).toEqual([]);
  });
});
