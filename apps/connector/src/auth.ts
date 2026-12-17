import crypto from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import type { SourceType } from "@one-connector/contracts";

export interface AuthenticatedSource {
  readonly sourceId: string;
  readonly sourceType: SourceType;
}

export interface AccessJwtClaims {
  readonly common_name?: string;
  readonly sub?: string;
}

export type VerifyAccessJwtFn = (token: string) => Promise<AccessJwtClaims>;

export interface AuthServiceOptions {
  readonly localApiKey: string;
  readonly tunnelApiKey?: string;
  readonly cfAccessTeamDomain?: string;
  readonly cfAccessAud?: string;
  readonly sourceMap: Readonly<Record<string, string>>;
  readonly verifyAccessJwt?: VerifyAccessJwtFn;
}

export class AuthError extends Error {
  readonly statusCode: 401 | 403;

  constructor(statusCode: 401 | 403, message: string) {
    super(message);
    this.name = "AuthError";
    this.statusCode = statusCode;
  }
}

function sha256Buffer(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

function timingSafeEqualHash(candidate: string, expectedHash: Buffer): boolean {
  if (candidate.length === 0) return false;
  const candidateHash = sha256Buffer(candidate);
  return crypto.timingSafeEqual(candidateHash, expectedHash);
}

function extractBearerToken(authorizationHeader: string | undefined): string | undefined {
  if (!authorizationHeader) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());
  return match?.[1]?.trim();
}

export class AuthService {
  readonly #localApiKeyHash: Buffer | undefined;
  readonly #tunnelApiKeyHash: Buffer | undefined;
  readonly #hashedSourceMap: Array<{ readonly clientIdHash: Buffer; readonly sourceId: string }>;
  readonly #verifyAccessJwt: VerifyAccessJwtFn | undefined;

  constructor(options: AuthServiceOptions) {
    this.#localApiKeyHash = options.localApiKey ? sha256Buffer(options.localApiKey) : undefined;
    this.#tunnelApiKeyHash = options.tunnelApiKey ? sha256Buffer(options.tunnelApiKey) : undefined;
    this.#hashedSourceMap = Object.entries(options.sourceMap).map(([clientId, sourceId]) => ({
      clientIdHash: sha256Buffer(clientId),
      sourceId,
    }));

    if (options.verifyAccessJwt) {
      this.#verifyAccessJwt = options.verifyAccessJwt;
    } else if (options.cfAccessTeamDomain && options.cfAccessAud) {
      const normalizedDomain = options.cfAccessTeamDomain
        .replace(/^https?:\/\//i, "")
        .replace(/\/+$/, "");
      const issuer = `https://${normalizedDomain}`;
      const jwks = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
      const audience = options.cfAccessAud;

      this.#verifyAccessJwt = async (token: string): Promise<AccessJwtClaims> => {
        const { payload } = await jwtVerify(token, jwks, {
          issuer,
          audience,
        });
        return {
          common_name: typeof payload.common_name === "string" ? payload.common_name : undefined,
          sub: typeof payload.sub === "string" ? payload.sub : undefined,
        };
      };
    }
  }

  /**
   * Fail-closed authentication:
   * - If `Cf-Access-Jwt-Assertion` is present, validate it strictly and NEVER
   *   fall back to a local Bearer key.
   * - Otherwise (local dev), require constant-time Bearer key match.
   */
  async authenticateRequest(headers: {
    readonly accessJwt?: string;
    readonly authorization?: string;
  }): Promise<AuthenticatedSource> {
    const accessJwt = headers.accessJwt?.trim();

    if (accessJwt) {
      if (!this.#verifyAccessJwt) {
        throw new AuthError(403, "Cloudflare Access JWT verification is not configured");
      }

      let claims: AccessJwtClaims;
      try {
        claims = await this.#verifyAccessJwt(accessJwt);
      } catch {
        throw new AuthError(401, "Invalid Cloudflare Access JWT");
      }

      const clientId = claims.common_name?.trim();
      if (!clientId) {
        throw new AuthError(403, "Access JWT missing Service Token common_name");
      }

      const matched = this.#hashedSourceMap.find((entry) =>
        timingSafeEqualHash(clientId, entry.clientIdHash),
      );
      if (!matched) {
        throw new AuthError(403, "Unrecognized Cloudflare Access Service Token");
      }

      if (this.#tunnelApiKeyHash) {
        const bearer = extractBearerToken(headers.authorization);
        if (!bearer || !timingSafeEqualHash(bearer, this.#tunnelApiKeyHash)) {
          throw new AuthError(401, "Invalid tunnel Bearer token");
        }
      }

      return {
        sourceId: matched.sourceId,
        sourceType: "tunnel",
      };
    }

    if (!this.#localApiKeyHash) {
      throw new AuthError(401, "Local API key is not configured");
    }

    const bearer = extractBearerToken(headers.authorization);
    if (!bearer || !timingSafeEqualHash(bearer, this.#localApiKeyHash)) {
      throw new AuthError(401, "Invalid or missing Bearer token");
    }

    return {
      sourceId: "local-dev",
      sourceType: "local",
    };
  }
}
