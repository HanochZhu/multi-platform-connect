import { timingSafeEqual } from "node:crypto";

export interface TokenHeaders {
  authorization?: string | string[];
  "x-mpc-token"?: string | string[];
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function tokensEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

export function readRequestToken(headers: TokenHeaders): string {
  const authorization = firstHeader(headers.authorization);
  if (authorization?.startsWith("Bearer ")) {
    return authorization.slice("Bearer ".length).trim();
  }
  return firstHeader(headers["x-mpc-token"])?.trim() ?? "";
}

export function isAuthorized(headers: TokenHeaders, expectedToken: string): boolean {
  const provided = readRequestToken(headers);
  if (!provided || !expectedToken) {
    return false;
  }
  return tokensEqual(provided, expectedToken);
}
