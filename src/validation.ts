import { SemcacheError, type DeleteRequest, type SetRequest } from "./types.js";

export function validateNonEmptyString(name: string, value: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${name} must be a non-empty string`);
  }
  return value;
}

export function validateDefaultExpireInSeconds(seconds: number): number {
  if (typeof seconds !== "number" || !Number.isSafeInteger(seconds) || seconds <= 0) {
    throw new Error("defaultExpireInSeconds must be a positive finite integer");
  }
  return seconds;
}

export function validatePositiveTimeoutMs(name: string, ms: number): number {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) {
    throw new Error(`${name} must be a finite number > 0`);
  }
  return ms;
}

export function validateConcurrency(concurrency?: number): number {
  if (concurrency === undefined) return 8;
  if (typeof concurrency !== "number" || !Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new Error("concurrency must be a positive finite integer");
  }
  return concurrency;
}

export function validateTtl(expireInSeconds?: number, expireAt?: Date | string): void {
  if (expireInSeconds !== undefined && expireAt !== undefined) {
    throw new SemcacheError({
      kind: "invalid_input",
      status: 400,
      detail: "expireInSeconds and expireAt are mutually exclusive",
      fields: [
        { field: "expire_in_seconds", message: "cannot be combined with expire_at" },
        { field: "expire_at", message: "cannot be combined with expire_in_seconds" },
      ],
    });
  }

  if (expireInSeconds !== undefined) {
    if (
      typeof expireInSeconds !== "number" ||
      !Number.isSafeInteger(expireInSeconds) ||
      expireInSeconds <= 0
    ) {
      throw new SemcacheError({
        kind: "invalid_input",
        status: 400,
        detail: "expireInSeconds must be a positive finite integer",
        fields: [{ field: "expire_in_seconds", message: "must be a positive integer" }],
      });
    }
  }

  if (expireAt !== undefined) {
    if (expireAt instanceof Date) {
      if (Number.isNaN(expireAt.getTime())) {
        throw new SemcacheError({
          kind: "invalid_input",
          status: 400,
          detail: "expireAt must be a valid Date",
          fields: [{ field: "expire_at", message: "must be a valid date" }],
        });
      }
    } else if (typeof expireAt !== "string" || expireAt.trim().length === 0) {
      throw new SemcacheError({
        kind: "invalid_input",
        status: 400,
        detail: "expireAt must be a non-empty ISO-8601 timestamp or Date",
        fields: [{ field: "expire_at", message: "must not be empty" }],
      });
    }
  }
}

export function validateIfRevision(ifRevision: unknown): void {
  if (ifRevision === undefined) return;
  if (typeof ifRevision !== "number" || !Number.isSafeInteger(ifRevision) || ifRevision < 1) {
    throw new SemcacheError({
      kind: "invalid_input",
      status: 400,
      detail: "ifRevision must be a finite integer >= 1",
      fields: [{ field: "if_revision", message: "must be an integer >= 1" }],
    });
  }
}

export function validateDeleteRequest(req: DeleteRequest): void {
  validateIfRevision(req.ifRevision);
}

export function validateSetRequest(req: SetRequest): void {
  if (typeof req.answer !== "string") {
    throw new SemcacheError({
      kind: "invalid_input",
      status: 400,
      detail: "answer must be a string",
      fields: [{ field: "answer", message: "must be a string" }],
    });
  }
  validateTtl(req.expireInSeconds, req.expireAt);

  const hasOnlyIfNew = req.onlyIfNew === true;
  const hasIfMatch = req.ifMatch !== undefined;
  const hasIfRevision = req.ifRevision !== undefined;
  const preconditionCount =
    (hasOnlyIfNew ? 1 : 0) + (hasIfMatch ? 1 : 0) + (hasIfRevision ? 1 : 0);

  if (preconditionCount > 1) {
    throw new SemcacheError({
      kind: "invalid_input",
      status: 400,
      detail: "onlyIfNew, ifMatch, and ifRevision are mutually exclusive",
    });
  }

  validateIfRevision(req.ifRevision);

  if (req.ifMatch !== undefined && req.ifMatch.trim().length === 0) {
    throw new SemcacheError({
      kind: "invalid_input",
      status: 400,
      detail: "ifMatch must not be empty",
      fields: [{ field: "if_match", message: "must not be empty" }],
    });
  }
}
