// The admin for a team (D64, stage 4): which people are admins and which are viewers, from the groups (or roles) that the company's
// identity provider puts in the ID token, and what the admin sends of its audit log to the company's collector (audit-export.ts).
//
// `admin.roles` of platform.json names the claim and the values that give each role:
//   { "claim": "groups", "admin": ["/platform/admins"], "viewer": ["/platform/readers"] }
// Without it the admin does what it always did: the realm roles `plugbricks-admin` and `plugbricks-viewer` of the token (a Keycloak
// realm role, D15). With it, only what it names counts: a person who holds `plugbricks-admin` but no listed value has no role. Values are
// compared whole and exactly (a group is "/platform/admins", never a prefix: "/platform" would give a role to every subgroup).
import { issue, type Issue } from "./issues.js";

export interface AdminRoleSettings {
  /** The claim of the ID token that holds the groups or roles: `groups`, `roles`, or a path such as `realm_access.roles`. */
  claim?: string;
  /** The values of the claim that give the role of admin (actions), and that of viewer (read only). Admin wins. */
  admin?: string[];
  viewer?: string[];
}

export interface AdminSettings {
  roles?: AdminRoleSettings;
}

const where = (path: string) => `platform.json#/admin/${path}`;
const MAX_VALUES = 100;
const MAX_VALUE_LENGTH = 512;
/** A claim path: names of an object, joined with "." (a name that holds a dot, as an Entra extension does, is not reachable). */
const CLAIM = /^[A-Za-z_][A-Za-z0-9_:-]*(\.[A-Za-z_][A-Za-z0-9_:-]*)*$/;

/** What platform.json's admin settings get wrong, before the admin starts. */
export function checkAdminSettings(settings: { admin?: AdminSettings }): Issue[] {
  const roles = settings.admin?.roles;
  if (roles === undefined) return [];
  const out: Issue[] = [];
  const bad = (path: string, reason: string) => out.push(issue("ADMIN_ROLES_INVALID", where(`roles/${path}`), { reason }));
  if (typeof roles.claim !== "string" || !CLAIM.test(roles.claim)) {
    bad("claim", 'name the claim of the ID token that holds the groups: "groups", "roles", or a path such as "realm_access.roles"');
  }
  const seen = new Map<string, string>();
  for (const role of ["admin", "viewer"] as const) {
    const values = roles[role];
    if (values === undefined) continue;
    if (!Array.isArray(values) || values.length === 0 || values.length > MAX_VALUES) {
      bad(role, `give between 1 and ${MAX_VALUES} values, or leave "${role}" out`);
      continue;
    }
    for (const [i, v] of values.entries()) {
      if (typeof v !== "string" || v === "" || v !== v.trim() || v.length > MAX_VALUE_LENGTH) {
        bad(`${role}/${i}`, `a value is a text with no space around it, at most ${MAX_VALUE_LENGTH} characters`);
      } else if (seen.has(v)) {
        bad(`${role}/${i}`, `"${v}" is already given to ${seen.get(v)}: a value gives one role`);
      } else seen.set(v, role);
    }
  }
  if (roles.admin === undefined && roles.viewer === undefined) bad("admin", 'name the values that give "admin", "viewer", or both');
  return out;
}

/** The value of a claim by its path, or undefined. A path goes through objects only. */
function claimValue(claims: Record<string, unknown>, path: string): unknown {
  let at: unknown = claims;
  for (const name of path.split(".")) {
    if (typeof at !== "object" || at === null || Array.isArray(at) || !Object.hasOwn(at, name)) return undefined;
    at = (at as Record<string, unknown>)[name];
  }
  return at;
}

/** The texts a claim holds: a list of texts, or one text (a claim of a single group is often written as a text). */
function textsOf(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

export interface Granted {
  role: "admin" | "viewer";
  /** The value of the claim that gave it: what the audit says the right comes from. */
  grant: string;
}

export interface Refusal {
  /** What the person is told: why the token gives no role. Never the values of their groups. */
  reason: string;
}

/**
 * The role a token gives. Without settings, the realm roles of Keycloak (`realm_access.roles`, or `roles`) named plugbricks-admin and
 * plugbricks-viewer, as before; with them, the claim and the values they name. Admin wins when both are held.
 */
export function roleOf(claims: Record<string, unknown>, settings: AdminRoleSettings | undefined): Granted | Refusal {
  if (settings === undefined) {
    const held = [...textsOf(claimValue(claims, "realm_access.roles")), ...textsOf(claims.roles)];
    if (held.includes("plugbricks-admin")) return { role: "admin", grant: "plugbricks-admin" };
    if (held.includes("plugbricks-viewer")) return { role: "viewer", grant: "plugbricks-viewer" };
    return { reason: "signed in, but this account has neither plugbricks-viewer nor plugbricks-admin in its ID token" };
  }
  const claim = settings.claim ?? "";
  const held = textsOf(claimValue(claims, claim));
  for (const role of ["admin", "viewer"] as const) {
    const grant = (settings[role] ?? []).find((v) => held.includes(v));
    if (grant !== undefined) return { role, grant };
  }
  // Azure AD sends no groups when there are too many of them, and says so: a link to ask for them, which plugbricks does not follow.
  const names = claimValue(claims, "_claim_names");
  if (typeof names === "object" && names !== null && Object.hasOwn(names, claim)) {
    return {
      reason: `signed in, but the ID token has no "${claim}": the identity provider says there are too many to send (its "_claim_names"). Give the application a group filter, or use roles`,
    };
  }
  return { reason: `signed in, but no value of the "${claim}" claim of the ID token gives this account a role of the admin` };
}
