/** Expected source-validation failures, safe to return to local API clients. */
export class OperationSourceError extends Error {
  readonly status: number;

  constructor(
    readonly code: "OP_SOURCE_NOT_FOUND" | "OP_SOURCE_UNREADABLE" | "OP_SOURCE_INVALID" | "OP_SOURCE_CHANGED",
    message: string,
    readonly sourcePath?: string,
  ) {
    super(message);
    this.name = "OperationSourceError";
    this.status = code === "OP_SOURCE_NOT_FOUND" ? 404 : code === "OP_SOURCE_CHANGED" ? 409 : 422;
  }
}
