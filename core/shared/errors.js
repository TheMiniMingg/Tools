// Error types shared by the core. Each carries a stable `code` that the CLI,
// MCP server and runner can switch on.

export class IntegrityError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'IntegrityError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

/** Input failed validation. Nothing was saved. */
export class ValidationError extends IntegrityError {
  constructor(message, details) {
    super('VALIDATION', message, details);
    this.name = 'ValidationError';
  }
}

/** The write was refused by a rule (stale amendment, wrong arm, ...). Nothing was saved. */
export class RejectedError extends IntegrityError {
  constructor(code, message, details) {
    super(code, message, details);
    this.name = 'RejectedError';
  }
}

/** Optimistic write lost a race; the store retries these itself. */
export class ConflictError extends IntegrityError {
  constructor(message, details) {
    super('CONFLICT', message, details);
    this.name = 'ConflictError';
  }
}

/** Stored data failed an integrity check. */
export class IntegrityViolation extends IntegrityError {
  constructor(message, details) {
    super('INTEGRITY', message, details);
    this.name = 'IntegrityViolation';
  }
}
