// An identity provider of the company's (D55, the `oidc` capability): Keycloak, Entra ID, Okta or any other that speaks OpenID Connect,
// in place of the brick that provides `oidc`. The brick stays installed and is marked `external`; what the router and the services need
// to check and to ask for tokens goes in `bricks.<name>.external.oidc`:
//
//   "keycloak": { "source": "...", "external": { "oidc": { "issuer": "https://idp.example/realms/corp", "jwksUrl": "https://idp.example/realms/corp/protocol/openid-connect/certs",
//                                                          "audience": "plugbricks-router", "tokenUrl": "https://idp.example/realms/corp/protocol/openid-connect/token" } } }
//
// These are addresses and a name, never secrets: the router reads them when its configuration is written (D19), so they cannot be a secret,
// which that step does not read. What is secret, the id and the secret of each service's client, is given by the company as any other
// variable of a brick served elsewhere (D55): `PB_<BRICK>__<SERVICE>__OIDC_CLIENT_ID` and `..._OIDC_CLIENT_SECRET`. plugbricks creates nothing
// in the provider (no administrator account of the company's passes through it): it says what the provider must hold (`identityNeeds`).
import { issue, type Issue } from "./issues.js";

export interface ExternalOidc {
  /** The `iss` of the tokens, as the provider writes it: compared as it is, so never rewritten here. */
  issuer: string;
  /** Where the router and the services read the keys that sign the tokens: an address a container reaches. */
  jwksUrl: string;
  /** The `aud` the router requires. */
  audience: string;
  /** Where a service asks for its own token (client credentials): an address a container reaches. */
  tokenUrl: string;
}

export type ExternalSetting = boolean | { oidc?: ExternalOidc };

/** The variables of the `oidc` capability that the settings give, and the field that gives each. The others are the company's secrets. */
export const OIDC_GIVEN: Readonly<Record<string, keyof ExternalOidc>> = {
  OIDC_ISSUER: "issuer",
  OIDC_JWKS_URL: "jwksUrl",
  OIDC_AUDIENCE: "audience",
  OIDC_TOKEN_URL: "tokenUrl",
};

/** What the provider must contain for the platform's tokens to work, from the plan: one entry per service that has a client. */
export interface IdentityNeed {
  /** The service that is a client of the provider. */
  brick: string;
  /** The roles its API asks of a token (D22): to create on its client, and put in the tokens. */
  roles: string[];
  /** `<brick>/<role>`: the roles its own account must hold, to call the APIs it depends on. */
  grants: string[];
  /** The scopes of the protected fields it reads (D44). */
  scopes: string[];
}

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[?::1\]?)$/i;
const where = (brick: string, path = "") => `platform.json#/bricks/${brick}/external/oidc${path}`;
const FIELDS = ["issuer", "jwksUrl", "audience", "tokenUrl"] as const;

/** The settings of a brick, or undefined: the brick is not external, or is external with nothing else said. */
export function externalOidcOf(setting: ExternalSetting | undefined): ExternalOidc | undefined {
  return typeof setting === "object" && setting !== null ? setting.oidc : undefined;
}

/** Whether the setting makes the brick external: `true`, or an object (which says more about it). */
export const isExternalSetting = (setting: ExternalSetting | undefined): boolean =>
  setting === true || (typeof setting === "object" && setting !== null);

/** An address: http or https, a host, no user or password, no query and no fragment. */
function addressProblem(text: string): string | undefined {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return "write it as https://host/path";
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.hostname === "") return "write it as https://host/path";
  // The value is not repeated: an address with a password would end up in a message.
  if (url.username !== "" || url.password !== "")
    return "no user and no password in an address: platform.json is read by everyone who reads the project";
  if (url.search !== "" || url.hash !== "") return "no query and no fragment";
  return undefined;
}

/** What `external.oidc` gets wrong, before anything is built. */
export function checkExternalOidc(settings: { bricks: Record<string, { external?: ExternalSetting }> }): Issue[] {
  const out: Issue[] = [];
  for (const [brick, entry] of Object.entries(settings.bricks)) {
    const o = externalOidcOf(entry.external);
    if (o === undefined) continue;
    const bad = (field: string, reason: string) => out.push(issue("EXTERNAL_OIDC_INVALID", where(brick, `/${field}`), { brick, reason }));
    for (const field of FIELDS) {
      const value = (o as unknown as Record<string, unknown>)[field];
      if (typeof value !== "string" || value.trim() === "") {
        bad(
          field,
          field === "audience"
            ? "name the audience the router requires of a token"
            : `give the ${field === "jwksUrl" ? "address of the keys" : field === "tokenUrl" ? "address where a service asks for a token" : "issuer"} of your provider`,
        );
      } else if (field === "audience") {
        if (value !== value.trim() || value.length > 256) bad(field, "a text with no space around it, at most 256 characters");
      } else {
        const problem = addressProblem(value);
        if (problem) bad(field, problem);
        // Fetched from a container (the router, the services): the machine's own address there is the container itself (D33's rule).
        else if (field !== "issuer" && LOOPBACK.test(new URL(value).hostname)) {
          bad(
            field,
            `${new URL(value).hostname} inside a container is the container itself: name the address a container reaches (a host name), or host.docker.internal for a provider on this machine`,
          );
        }
      }
    }
  }
  return out;
}

/**
 * What the company's provider must hold, written for a person (D55): printed by `generate` and `doctor`. plugbricks creates none of it. The names
 * of the secrets that carry each service's client are the ones `plugbricks secrets list` gives.
 */
export function identityLines(brick: string, settings: ExternalOidc, needs: IdentityNeed[]): string[] {
  const lines = [
    `Your identity provider (bricks.${brick}.external.oidc) must hold what the tokens need; plugbricks creates none of it:`,
    `  issuer ${settings.issuer}, whose keys are at ${settings.jwksUrl}; the router requires the audience "${settings.audience}" (the tokens of the clients carry it)`,
  ];
  for (const n of needs) {
    const parts = [
      `a client for ${n.brick} (its id and secret: plugbricks secrets list, the OIDC_CLIENT_ID and OIDC_CLIENT_SECRET of ${n.brick}), with the token address ${settings.tokenUrl}`,
      ...(n.roles.length ? [`the roles ${n.roles.join(", ")}, which its tokens carry`] : []),
      ...(n.grants.length ? [`its account holding ${n.grants.join(", ")} (the roles of the APIs it calls)`] : []),
      ...(n.scopes.length ? [`the scopes ${n.scopes.join(", ")}`] : []),
    ];
    lines.push(`  ${n.brick}: ${parts.join("; ")}`);
  }
  return lines;
}
