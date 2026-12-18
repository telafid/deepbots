/** Base class for store failures. Never carries driver detail (SQL text, constraint names). */
export class StoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreError";
  }
}

/** A write hit an existing unique key (duplicate id or name). */
export class StoreConflictError extends StoreError {
  constructor(message: string) {
    super(message);
    this.name = "StoreConflictError";
  }
}

/** A decision lost the race: the approval is no longer pending. */
export class NotPendingError extends StoreError {
  constructor(message: string) {
    super(message);
    this.name = "NotPendingError";
  }
}

/** A proposal or decision that cannot happen in the current state (name clash, cap, already decided). */
export class SkillConflictError extends StoreError {
  constructor(message: string) {
    super(message);
    this.name = "SkillConflictError";
  }
}
