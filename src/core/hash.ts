import { createHash } from 'node:crypto';

/** SHA-256 hex digest of a string or buffer. */
export function sha256(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

/** Stable hash of a list: order-insensitive unless already sorted by caller. */
export function sha256Json(value: unknown): string {
  return sha256(JSON.stringify(value));
}

export function shortHash(hash: string, length = 8): string {
  return hash.slice(0, length);
}
