import { describe, expect, it } from 'vitest';
import { extractSkeleton, interfaceHashOf } from '../src/extractors/index.js';
import { extractJsTs, scanJs } from '../src/extractors/tsjs.js';
import { extractPython } from '../src/extractors/python.js';

const TS_SOURCE = `/**
 * Auth module: login and session helpers.
 */
import { db } from '../db';
import type { User } from '../types';

const secret = process.env.JWT_SECRET;

/** Log a user in. */
export async function login(username: string, password: string): Promise<User> {
  return db.findUser(username, password);
}

export function logout(): void {
  // clear session
}

export interface AuthOptions {
  remember: boolean;
}

export type Role = 'admin' | 'user';

export enum Status { Active, Disabled }

export const createSession = async (userId: string, ttl: number): Promise<string> => {
  return 'token';
};

export class AuthService extends Base implements Disabled {
  constructor(private readonly db: Db) {}
  public authenticate(token: string): boolean { return true; }
  private internalHelper(): void {}
  async refresh(token: string): Promise<string> { return token; }
}

app.post('/api/login', (req, res) => res.send('ok'));
router.get("/api/users/:id", handler);

export { login as signIn };
`;

describe('TS/JS extractor', () => {
  it('extracts exported symbols, signatures, classes, routes, env keys and imports', () => {
    const result = extractJsTs('src/auth/login.ts', TS_SOURCE);
    expect(result.ok).toBe(true);
    expect(result.symbols).toEqual(
      expect.arrayContaining([
        'AuthOptions', 'AuthService', 'Role', 'Status', 'createSession', 'login', 'logout', 'signIn',
      ]),
    );
    expect(result.symbols).not.toContain('internalHelper');
    expect(result.interfaceItems).toEqual(
      expect.arrayContaining([
        'export async function login(username: string, password: string): Promise<User>',
        'export function logout(): void',
        'export interface AuthOptions',
        'export class AuthService extends Base implements Disabled',
        'AuthService.constructor(private readonly db: Db)',
        'AuthService.public authenticate(token: string): boolean',
        'AuthService.async refresh(token: string): Promise<string>',
        'route POST /api/login',
        'route GET /api/users/:id',
        'env JWT_SECRET',
      ]),
    );
    expect(result.interfaceItems.some((item) => item.includes('internalHelper'))).toBe(false);
    expect(result.skeleton).toContain('// skeleton: src/auth/login.ts');
    expect(result.skeleton).toContain('route POST /api/login');
    expect(result.imports).toEqual(expect.arrayContaining(['../db', '../types']));
    expect(result.docs.join(' ')).toContain('Auth module');
    expect(result.docs.join(' ')).toContain('Log a user in');
  });

  it('keeps ifaceHash identical for comment / formatting / implementation-only edits', () => {
    const before = extractJsTs('src/auth/login.ts', TS_SOURCE);
    const edited = TS_SOURCE
      .replace('return db.findUser(username, password);', 'const found = db.findUser(username, password);\n  // implementation detail changed\n  return found;')
      .replace('// clear session', '/* completely different comment */')
      .replace('export function logout(): void {\n  /* completely different comment */\n}', 'export function logout(): void {\n  console.log("bye");\n}');
    const after = extractJsTs('src/auth/login.ts', edited);
    expect(after.ok).toBe(true);
    expect(after.symbols).toEqual(before.symbols);
    expect(after.interfaceItems).toEqual(before.interfaceItems);
    expect(interfaceHashOf(after)).toBe(interfaceHashOf(before));
  });

  it('changes ifaceHash when a signature, export, route or env key changes', () => {
    const before = extractJsTs('src/auth/login.ts', TS_SOURCE);
    const signatureChanged = TS_SOURCE.replace(
      'export async function login(username: string, password: string): Promise<User>',
      'export async function login(username: string, password: string, remember: boolean): Promise<User>',
    );
    expect(interfaceHashOf(extractJsTs('src/auth/login.ts', signatureChanged))).not.toBe(interfaceHashOf(before));

    const newExport = `${TS_SOURCE}\nexport function resetPassword(email: string): Promise<void> { return Promise.resolve(); }\n`;
    const withExport = extractJsTs('src/auth/login.ts', newExport);
    expect(withExport.symbols).toContain('resetPassword');
    expect(interfaceHashOf(withExport)).not.toBe(interfaceHashOf(before));

    const newRoute = TS_SOURCE.replace("app.post('/api/login'", "app.post('/api/v2/login'");
    expect(interfaceHashOf(extractJsTs('src/auth/login.ts', newRoute))).not.toBe(interfaceHashOf(before));

    const newEnv = TS_SOURCE.replace('process.env.JWT_SECRET', 'process.env.JWT_REFRESH_SECRET');
    const envResult = extractJsTs('src/auth/login.ts', newEnv);
    expect(envResult.interfaceItems).toContain('env JWT_REFRESH_SECRET');
    expect(interfaceHashOf(envResult)).not.toBe(interfaceHashOf(before));
  });

  it('handles CommonJS exports and ignores strings/comments containing export-like text', () => {
    const cjs = `
// export function fake() {}
const text = "export function nope() {}";
function helper() { return '{'; }
module.exports.login = function login(a, b) { return a && b; };
module.exports = { logout, version: '1' };
exports.reset = () => {};
`;
    const result = extractJsTs('lib/auth.js', cjs);
    expect(result.ok).toBe(true);
    expect(result.symbols).toEqual(expect.arrayContaining(['login', 'logout', 'reset']));
    expect(result.symbols).not.toContain('fake');
    expect(result.symbols).not.toContain('nope');
    expect(result.interfaceItems).toContain('export login');
  });

  it('falls back to plain text when a file cannot be parsed', () => {
    const broken = 'export function oops(a: string { return a;';
    const scan = scanJs(broken);
    expect(scan.error).toMatch(/unbalanced|unclosed/);
    const result = extractSkeleton('src/broken.ts', broken);
    expect(result.ok).toBe(false);
    expect(result.symbols).toEqual([]);
    expect(result.skeleton).toBe('');
  });

  it('treats unsupported languages as plain text without throwing', () => {
    const result = extractSkeleton('docs/notes.md', '# hello\nexport const nope = 1;');
    expect(result.ok).toBe(false);
    expect(result.symbols).toEqual([]);
    expect(interfaceHashOf(result)).toBeNull();
  });
});

const PY_SOURCE = `"""Billing module docstring: charge and refund customers."""
from __future__ import annotations
import os
from ..db import Session

API_KEY = os.environ["BILLING_KEY"]

class BillingError(Exception):
    """Raised when a charge fails."""

    def __init__(self, message: str) -> None:
        super().__init__(message)

    def _private(self) -> None:
        pass

    def retryable(self) -> bool:
        return True


def charge(amount: float, currency: str = "USD") -> str:
    """Charge a customer and return the transaction id."""
    return "tx"


async def refund(tx_id: str) -> bool:
    return True


def _internal_helper(x):
    return x


@app.post("/api/charges")
@router.get('/api/charges/{tx_id}')
async def create_charge():
    pass

@app.route("/api/refunds", methods=["GET", "POST"])
def refunds():
    pass
`;

describe('Python extractor', () => {
  it('extracts public symbols, class methods, routes, env keys, imports and docstrings', () => {
    const result = extractPython('src/billing/charge.py', PY_SOURCE);
    expect(result.ok).toBe(true);
    expect(result.symbols).toEqual(expect.arrayContaining(['API_KEY', 'BillingError', 'charge', 'refund', 'create_charge', 'refunds']));
    expect(result.symbols).not.toContain('_internal_helper');
    expect(result.interfaceItems).toEqual(
      expect.arrayContaining([
        'def charge(amount: float, currency: str = "USD") -> str',
        'async def refund(tx_id: str) -> bool',
        'class BillingError(Exception)',
        'BillingError.def __init__(self, message: str) -> None',
        'BillingError.def retryable(self) -> bool',
        'route POST /api/charges',
        'route GET /api/charges/{tx_id}',
        'route GET /api/refunds',
        'route POST /api/refunds',
        'env BILLING_KEY',
      ]),
    );
    expect(result.interfaceItems.some((item) => item.includes('_private'))).toBe(false);
    expect(result.interfaceItems.some((item) => item.includes('_internal_helper'))).toBe(false);
    expect(result.skeleton).toContain('# skeleton: src/billing/charge.py');
    expect(result.imports).toEqual(expect.arrayContaining(['__future__', '..db']));
    expect(result.docs.join(' ')).toContain('Billing module docstring');
    expect(result.docs.join(' ')).toContain('Charge a customer');
  });

  it('keeps ifaceHash identical for docstring / comment / body edits and changes it for signatures', () => {
    const before = extractPython('src/billing/charge.py', PY_SOURCE);
    const edited = PY_SOURCE.replace('return "tx"', 'tx = "tx"\n    # body changed\n    return tx').replace(
      '"""Charge a customer and return the transaction id."""',
      '"""Reworded docstring only."""',
    );
    const after = extractPython('src/billing/charge.py', edited);
    expect(interfaceHashOf(after)).toBe(interfaceHashOf(before));

    const sigChanged = PY_SOURCE.replace(
      'def charge(amount: float, currency: str = "USD") -> str:',
      'def charge(amount: float, currency: str, idempotency_key: str) -> str:',
    );
    expect(interfaceHashOf(extractPython('src/billing/charge.py', sigChanged))).not.toBe(interfaceHashOf(before));
  });

  it('respects __all__ and falls back to plain text on broken syntax', () => {
    const withAll = `__all__ = ["public_api"]\n\ndef public_api():\n    pass\n\ndef other():\n    pass\n`;
    const result = extractPython('mod.py', withAll);
    expect(result.symbols).toEqual(['public_api']);

    const broken = extractPython('broken.py', 'def nope(a: str:\n    return a\n');
    expect(broken.ok).toBe(false);
    expect(broken.symbols).toEqual([]);
  });
});
