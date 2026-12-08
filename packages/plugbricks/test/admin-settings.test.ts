// The admin for a team (D64, stage 4): `admin.roles` of platform.json, and the role a token gives. The admin's own sign-in, against a
// provider, and the audit log sent to a collector are admin.test.ts and e2e-admin-audit.test.ts.
import { describe, expect, it } from "vitest";
import { checkAdminSettings, roleOf, type AdminRoleSettings } from "../src/admin-settings.js";

const reasons = (roles: unknown) =>
  checkAdminSettings({ admin: { roles: roles as AdminRoleSettings } }).map((i) => `${i.code} ${i.path} ${i.params.reason}`);

describe("admin.roles of platform.json", () => {
  it("takes a claim with the values of one role, or of both", () => {
    expect(reasons({ claim: "groups", admin: ["/ops"] })).toEqual([]);
    expect(reasons({ claim: "roles", viewer: ["reader"] })).toEqual([]);
    expect(reasons({ claim: "realm_access.roles", admin: ["a"], viewer: ["b", "c"] })).toEqual([]);
    expect(reasons({ claim: "https:custom-claim", admin: ["a"] })).toEqual([]);
    expect(checkAdminSettings({})).toEqual([]);
    expect(checkAdminSettings({ admin: {} })).toEqual([]);
  });

  it("refuses a claim that is not a name or a path of names", () => {
    for (const claim of [undefined, "", "a..b", ".a", "a.", "a b", "../x", "a/b", 3]) {
      expect(reasons({ claim, admin: ["x"] }), String(claim)).toEqual([
        expect.stringContaining("ADMIN_ROLES_INVALID platform.json#/admin/roles/claim"),
      ]);
    }
  });

  it("refuses what gives no role, a value that is no text, and one value given to two roles", () => {
    expect(reasons({ claim: "groups" })).toEqual([expect.stringContaining('name the values that give "admin", "viewer", or both')]);
    expect(reasons({ claim: "groups", admin: [] })).toEqual([expect.stringContaining("between 1 and 100 values")]);
    expect(reasons({ claim: "groups", admin: "ops" })).toEqual([expect.stringContaining("between 1 and 100 values")]);
    expect(reasons({ claim: "groups", admin: Array.from({ length: 101 }, (_, i) => `g${i}`) })).toEqual([
      expect.stringContaining("between 1 and 100"),
    ]);
    for (const value of ["", " ops", "ops ", 3, "x".repeat(513)]) {
      expect(reasons({ claim: "groups", admin: [value] }), String(value)).toEqual([
        expect.stringContaining("platform.json#/admin/roles/admin/0"),
      ]);
    }
    expect(reasons({ claim: "groups", admin: ["ops"], viewer: ["ops"] })).toEqual([
      expect.stringContaining('"ops" is already given to admin'),
    ]);
  });
});

describe("the role a token gives", () => {
  const roles = { claim: "groups", admin: ["/ops"], viewer: ["/dev", "readers"] };
  const grant = (claims: Record<string, unknown>, settings: AdminRoleSettings | undefined = roles) => roleOf(claims, settings);

  it("is admin when an admin value is held, even with viewer values, and says which", () => {
    expect(grant({ groups: ["/dev", "/ops"] })).toEqual({ role: "admin", grant: "/ops" });
    expect(grant({ groups: ["readers"] })).toEqual({ role: "viewer", grant: "readers" });
    expect(grant({ groups: "/ops" })).toEqual({ role: "admin", grant: "/ops" });
  });

  it("compares whole values, exactly: no prefix, no case folding, no space", () => {
    for (const groups of [["/ops/sub"], ["/OPS"], ["/ops "], ["ops"], ["/"], [], "", [3], [["/ops"]], { "/ops": true }]) {
      expect(grant({ groups }), JSON.stringify(groups)).toHaveProperty("reason");
    }
  });

  it("reads a claim by its path through objects, and never through a list or a prototype", () => {
    const nested: AdminRoleSettings = { claim: "resource_access.plugbricks.roles", admin: ["boss"] };
    expect(grant({ resource_access: { plugbricks: { roles: ["boss"] } } }, nested)).toEqual({ role: "admin", grant: "boss" });
    expect(grant({ resource_access: [{ plugbricks: { roles: ["boss"] } }] }, nested)).toHaveProperty("reason");
    expect(grant({}, { claim: "constructor.name", admin: ["Object"] })).toHaveProperty("reason");
    expect(grant({}, { claim: "__proto__.x", admin: ["x"] })).toHaveProperty("reason");
    // A property that an object only inherits is not one of the token's: if something polluted Object.prototype, it would not give a role.
    (Object.prototype as Record<string, unknown>).pbPolluted = ["boss"];
    try {
      expect(grant({}, { claim: "pbPolluted", admin: ["boss"] })).toHaveProperty("reason");
      expect(grant({ a: {} }, { claim: "a.pbPolluted", admin: ["boss"] })).toHaveProperty("reason");
    } finally {
      delete (Object.prototype as Record<string, unknown>).pbPolluted;
    }
  });

  it("does not take the realm roles of D15 when roles are given, and takes only them when they are not", () => {
    expect(grant({ realm_access: { roles: ["plugbricks-admin"] }, roles: ["plugbricks-admin"] })).toHaveProperty("reason");
    expect(roleOf({ realm_access: { roles: ["plugbricks-viewer"] } }, undefined)).toEqual({ role: "viewer", grant: "plugbricks-viewer" });
    expect(roleOf({ roles: ["plugbricks-admin", "plugbricks-viewer"] }, undefined)).toEqual({ role: "admin", grant: "plugbricks-admin" });
    expect(roleOf({ groups: ["/ops"] }, undefined)).toHaveProperty("reason");
  });

  it("says the groups were too many, without repeating what the provider sent", () => {
    const refusal = grant({
      _claim_names: { groups: "src1" },
      _claim_sources: { src1: { endpoint: "https://graph.example/secret-path" } },
    });
    expect(refusal).toHaveProperty("reason");
    const reason = (refusal as { reason: string }).reason;
    expect(reason).toContain('no "groups"');
    expect(reason).toContain("too many");
    expect(reason).not.toContain("graph.example");
    // The same token with another claim name asked for is an account with no role, not an overage.
    expect((grant({ _claim_names: { groups: "src1" } }, { claim: "roles", admin: ["x"] }) as { reason: string }).reason).not.toContain(
      "too many",
    );
  });
});
