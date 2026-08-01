/** Lỗi nghiệp vụ có mã HTTP + mã lỗi ổn định cho client. */
export class AppError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
  static badRequest(msg, d) { return new AppError(400, 'BAD_REQUEST', msg, d); }
  static unauthorized(msg = 'Unauthenticated') { return new AppError(401, 'UNAUTHENTICATED', msg); }
  static forbidden(msg = 'Forbidden') { return new AppError(403, 'FORBIDDEN', msg); }
  static notFound(msg = 'Resource not found') { return new AppError(404, 'NOT_FOUND', msg); }
  static conflict(msg, d) { return new AppError(409, 'CONFLICT', msg, d); }
  static unprocessable(msg, d) { return new AppError(422, 'UNPROCESSABLE', msg, d); }
  static upstream(msg, d) { return new AppError(502, 'UPSTREAM_ERROR', msg, d); }
  static unavailable(msg, d) { return new AppError(503, 'SERVICE_UNAVAILABLE', msg, d); }
}

/** Chuẩn hoá lỗi theo RFC 7807 (application/problem+json). */
export function errorHandler(logger) {
  // eslint-disable-next-line no-unused-vars
  return (err, req, res, _next) => {
    const status = err.status || 500;
    if (status >= 500) logger.error({ err, path: req.path }, 'unhandled_error');
    else logger.warn({ code: err.code, path: req.path, msg: err.message }, 'business_error');

    res.status(status).type('application/problem+json').json({
      type: `https://docs.voltgo.io/errors/${err.code || 'INTERNAL_ERROR'}`,
      title: err.code || 'INTERNAL_ERROR',
      status,
      detail: status >= 500 ? 'Internal server error' : err.message,
      instance: req.originalUrl,
      correlationId: req.correlationId,
      errors: err.details
    });
  };
}

export const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
