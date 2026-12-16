/** Shared helpers for the msgraph unit tests. */

/** Build an unsigned JWT-shaped string whose payload is `claims` (the code only reads the payload). */
export function makeJwt(claims: Record<string, unknown>): string {
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode(claims)}.signature`;
}
