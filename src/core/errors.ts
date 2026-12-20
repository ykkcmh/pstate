export class PstateError extends Error {
  readonly hint?: string;
  readonly exitCode: number;

  constructor(message: string, hint?: string, exitCode = 1) {
    super(message);
    this.name = 'PstateError';
    this.hint = hint;
    this.exitCode = exitCode;
  }
}

export function formatError(error: unknown): string {
  if (error instanceof PstateError) {
    return error.hint ? `${error.message}\nHint: ${error.hint}` : error.message;
  }
  if (error instanceof Error) return error.message;
  return String(error);
}
