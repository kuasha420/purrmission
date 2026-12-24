export class DomainError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = new.target.name;
    Error.captureStackTrace?.(this, new.target);
  }
}

export class UnauthorizedError extends DomainError {
  constructor(message = 'Unauthorized access') {
    super('UNAUTHORIZED', message);
  }
}

export class ForbiddenError extends DomainError {
  constructor(message = 'Action forbidden by policy') {
    super('FORBIDDEN', message);
  }
}

export class NotFoundError extends DomainError {
  constructor(message = 'Resource not found') {
    super('NOT_FOUND', message);
  }
}

export class ResourceNotFoundError extends NotFoundError {
  constructor(message = 'Resource not found') {
    super(message);
  }
}

export class ValidationError extends DomainError {
  constructor(message: string) {
    super('VALIDATION_FAILED', message);
  }
}

export class ConflictError extends DomainError {
  constructor(message: string) {
    super('CONFLICT', message);
  }
}

export class DuplicateError extends ConflictError {
  constructor(message: string) {
    super(message);
  }
}

export class RateLimitError extends DomainError {
  constructor(message = 'Rate limit exceeded') {
    super('RATE_LIMIT_EXCEEDED', message);
  }
}

export class DomainAuthorizationError extends ForbiddenError {
  constructor(message = 'Action forbidden by policy') {
    super(message);
  }
}

export class AmbiguousAuthenticationError extends DomainError {
  constructor(message = 'Cannot present both session cookie and Authorization header') {
    super('AMBIGUOUS_AUTHENTICATION', message);
  }
}

export class RecentAuthRequiredError extends DomainError {
  constructor(message = 'Recent authentication within the last 5 minutes is required') {
    super('RECENT_AUTH_REQUIRED', message);
  }
}

export class OAuthNotConfiguredError extends DomainError {
  constructor(message = 'Discord web OAuth is not configured') {
    super('OAUTH_NOT_CONFIGURED', message);
  }
}

export class OAuthCallbackError extends DomainError {
  constructor(message = 'Authentication could not be completed') {
    super('OAUTH_ERROR', message);
  }
}

export class OAuthIdentityMismatchError extends DomainError {
  constructor(message = 'Authenticated Discord identity does not match the active session') {
    super('OAUTH_IDENTITY_MISMATCH', message);
  }
}
