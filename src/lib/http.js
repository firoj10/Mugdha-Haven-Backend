export class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export function parse(schema, input) {
  const result = schema.safeParse(input ?? {});
  if (!result.success) {
    throw new HttpError(
      400,
      "Validation failed",
      result.error.issues.map((i) => ({ field: i.path.join("."), message: i.message }))
    );
  }
  return result.data;
}
