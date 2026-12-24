export class PawthyCliError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode = 1, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PawthyCliError';
    this.exitCode = exitCode;
  }
}

export function isPawthyCliError(error: unknown): error is PawthyCliError {
  return error instanceof PawthyCliError;
}
