import { createRemoteJWKSet, jwtVerify } from 'jose';
import { AppError } from './errors.js';
import { env } from './config.js';

let jwks = null;
function getJwks() {
  if (!jwks) jwks = createRemoteJWKSet(new URL(env('OIDC_JWKS_URI')), { cooldownDuration: 30000 });
  return jwks;
}

/**
 * Defense in depth: Kong đã chặn token không hợp lệ ở edge, nhưng service vẫn
 * tự verify chữ ký qua JWKS của Keycloak (zero-trust nội bộ) và tự map role.
 */
export function requireAuth(...requiredRoles) {
  const mode = env('AUTH_MODE', 'jwks');
  return async (req, _res, next) => {
    try {
      if (mode === 'none') {
        req.user = { sub: req.headers['x-debug-user'] || 'dev-user', roles: ['driver', 'operator'], email: 'dev@voltgo.io' };
        return next();
      }
      const raw = req.headers.authorization;
      if (!raw?.startsWith('Bearer ')) throw AppError.unauthorized('Missing bearer token');
      const { payload } = await jwtVerify(raw.slice(7), getJwks(), {
        issuer: env('OIDC_ISSUER'),
        clockTolerance: 10
      });
      const roles = [
        ...(payload.realm_access?.roles || []),
        ...Object.values(payload.resource_access || {}).flatMap((r) => r.roles || [])
      ];
      req.user = { sub: payload.sub, email: payload.email, name: payload.name, username: payload.preferred_username, roles, raw: payload };
      if (requiredRoles.length && !requiredRoles.some((r) => roles.includes(r))) {
        throw AppError.forbidden(`Requires one of roles: ${requiredRoles.join(', ')}`);
      }
      next();
    } catch (e) {
      next(e instanceof AppError ? e : AppError.unauthorized(`Invalid token: ${e.message}`));
    }
  };
}

/** Xác thực service-to-service nội bộ (không đi qua Kong). */
export function requireInternalKey() {
  const expected = env('INTERNAL_API_KEY', 'internal-dev-key');
  return (req, _res, next) => {
    if (req.headers['x-internal-key'] !== expected) return next(AppError.forbidden('Invalid internal key'));
    next();
  };
}
