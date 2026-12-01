import { timingSafeEqual } from "node:crypto";
import jwt from "jsonwebtoken";

export interface ConnectionUser {
  id: string;
  name?: string;
}

export interface VerifiedToken {
  user: ConnectionUser;
  /** When the token stops being valid, in milliseconds since the epoch. */
  expiresAt: number;
}

/** Verifies a browser token issued by Rails. Returns null when it is missing, forged or expired. */
export function verifyUserToken(token: string | null | undefined, secret: string): VerifiedToken | null {
  if (!token) return null;

  try {
    const payload = jwt.verify(token, secret, { algorithms: ["HS256"] });
    if (typeof payload === "string" || typeof payload.sub !== "string" || payload.sub === "") return null;
    if (typeof payload.exp !== "number") return null;

    return {
      user: { id: payload.sub, name: typeof payload.name === "string" ? payload.name : undefined },
      expiresAt: payload.exp * 1000,
    };
  } catch {
    return null;
  }
}

/** Checks an `Authorization: Bearer <token>` header against the shared internal token. */
export function isInternalRequest(authorization: string | undefined, internalToken: string): boolean {
  const presented = Buffer.from(authorization?.replace(/^Bearer /, "") ?? "");
  const expected = Buffer.from(internalToken);

  return presented.length === expected.length && timingSafeEqual(presented, expected);
}
