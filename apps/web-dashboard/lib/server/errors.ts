/**
 * The one error shape the API speaks.
 *
 * It lives in its own module because more than one module raises it, and a
 * shared error must not be imported through the route dispatcher — that
 * would make the dispatcher and the module that uses it depend on each
 * other.
 */
export class RequestError extends Error {
  status: number;
  /** Stable machine-readable marker a client can branch on; null for most errors. */
  code: string | null;
  constructor(status: number, message: string, code: string | null = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
