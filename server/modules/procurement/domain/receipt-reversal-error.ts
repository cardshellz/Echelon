export class ReceiptReversalError extends Error {
  constructor(message: string, public statusCode = 400, public details?: Record<string, unknown>) {
    super(message);
    this.name = "ReceiptReversalError";
  }
}
