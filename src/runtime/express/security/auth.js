/**
 * Module for managing identity and authorization
 * @module src/runtime/express/security/auth.js
 * @namespace Auth
 */

import jwt from 'jsonwebtoken';
import { loggerFactory } from '@underpostnet/runtime/logging';
import crypto from 'crypto';
import { promisify } from 'util';
import { UserDto, restrictionMessage, restrictionOf, uniqueConflict } from '../../../api/user/user.model.js';
import {
  commonAdminGuard,
  commonModeratorGuard,
  commonUserGuard,
  validatePassword,
} from '../../../client/components/core/CommonJs.js';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import slowDown from 'express-slow-down';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { DataBaseProviderService } from '../../../db/database-provider.js';
import { AUTH_CONTRIBUTION, documented, roleContribution } from '../domain/api-document.js';

const logger = loggerFactory(import.meta);

// Promisified crypto functions
const pbkdf2 = promisify(crypto.pbkdf2);

// Config with sane defaults and parsing
const config = {
  hashBytes: Number(process.env.PBKDF2_HASH_BYTES) || 32,
  saltBytes: Number(process.env.PBKDF2_SALT_BYTES) || 16,
  iterations: Number(process.env.PBKDF2_ITERATIONS) || 150_000,
  digest: process.env.PBKDF2_DIGEST || 'sha512',
  refreshTokenBytes: Number(process.env.REFRESH_TOKEN_BYTES) || 48,
  jwtAlgorithm: process.env.JWT_ALGORITHM || 'HS512', // consider RS256 with keys
  // Sessions one user keeps; a new sign-in drops the oldest beyond it.
  maxActiveSessions: Number(process.env.MAX_ACTIVE_SESSIONS) || 10,
};

const minutes = (name) => parseInt(process.env[name]) * 60 * 1000;

/**
 * Milliseconds a session lives without a refresh: the life of its refresh cookie. A session
 * whose last refresh is older is expired, whatever cookie a client still presents.
 * @returns {number}
 * @memberof Auth
 */
const sessionIdleLimit = () => minutes('ACCESS_EXPIRE_MINUTES');

/** The time of the last refresh of a session: its expiry minus the refresh window. */
const lastRefreshOf = (session) => new Date(session.expiresAt).getTime() - minutes('REFRESH_EXPIRE_MINUTES');

// ---------- Password hashing (async) ----------
/**
 * Hash password asynchronously using PBKDF2.
 * Stored format: iterations$salt$hash
 * @param {string} password The password to hash.
 * @returns {Promise<string>} The hashed password string.
 * @memberof Auth
 */
async function hashPassword(password) {
  const salt = crypto.randomBytes(config.saltBytes).toString('hex');
  const derived = await pbkdf2(password, salt, config.iterations, config.hashBytes, config.digest);
  return `${config.iterations}$${salt}$${derived.toString('hex')}`;
}

/**
 * Verify password using constant-time comparison
 * @param {string} password The password to verify.
 * @param {string} combined The stored hashed password string (iterations$salt$hash).
 * @returns {Promise<boolean>} True if the password is valid, false otherwise.
 * @memberof Auth
 */
async function verifyPassword(password, combined) {
  if (!combined) return false;
  const parts = combined.split('$');
  if (parts.length !== 3) return false;
  const [itersStr, salt, originalHex] = parts;
  const iterations = parseInt(itersStr, 10);
  const derived = await pbkdf2(password, salt, iterations, Buffer.from(originalHex, 'hex').length, config.digest);
  const original = Buffer.from(originalHex, 'hex');
  const ok = crypto.timingSafeEqual(derived, original);
  return ok;
}

// ---------- Token hashing & utilities ----------
/**
 * Hashes a token using SHA256.
 * @param {string} token The token to hash.
 * @returns {string|null} The hashed token as a hex string, or null if token is falsy.
 * @memberof Auth
 */
function hashToken(token) {
  if (!token) return null;
  return crypto.createHash('sha256').update(token).digest('hex');
}

/**
 * Generates a cryptographically secure random hex string.
 * @param {number} [bytes=config.refreshTokenBytes] The number of bytes to generate.
 * @returns {string} The random hex string.
 * @memberof Auth
 */
function generateRandomHex(bytes = config.refreshTokenBytes) {
  return crypto.randomBytes(bytes).toString('hex');
}

/**
 * Generates a JWT issuer and audience based on the host and path.
 * @param {object} options The options object.
 * @param {string} options.host The host name.
 * @param {string} options.path The path name.
 * @returns {object} The issuer and audience.
 * @memberof Auth
 */
function jwtIssuerAudienceFactory(options = { host: '', path: '' }) {
  const audience = `${options.host}${options.path === '/' ? '' : options.path}`;
  const issuer = `${audience}/api`;
  return { issuer, audience };
}

// ---------- JWT helpers ----------
/**
 * Signs a JWT payload.
 * @param {object} payload The payload to sign.
 * @param {object} [options={}] Additional JWT sign options.
 * @param {string} options.host The host name.
 * @param {string} options.path The path name.
 * @param {number} accessExpireMinutes The access token expiration in minutes.
 * @param {number} refreshExpireMinutes The refresh token expiration in minutes.
 * @returns {string} The signed JWT.
 * @throws {Error} If JWT key is not configured.
 * @memberof Auth
 */
function jwtSign(
  payload,
  options = { host: '', path: '' },
  accessExpireMinutes = process.env.ACCESS_EXPIRE_MINUTES,
  refreshExpireMinutes = process.env.REFRESH_EXPIRE_MINUTES,
) {
  const { issuer, audience } = jwtIssuerAudienceFactory(options);
  const signOptions = {
    algorithm: config.jwtAlgorithm,
    expiresIn: `${accessExpireMinutes}m`,
    issuer,
    audience,
  };

  if (!payload.jwtid) signOptions.jwtid = generateRandomHex();

  if (!process.env.JWT_SECRET) throw new Error('JWT key not configured');

  // Add refreshExpiresAt to the payload, which is the same as the token's own expiry.
  const now = Date.now();
  payload.refreshExpiresAt = now + refreshExpireMinutes * 60 * 1000;

  logger.info('JWT signed', { user: payload._id, role: payload.role, accessExpireMinutes, refreshExpireMinutes });

  return jwt.sign(payload, process.env.JWT_SECRET, signOptions);
}

/**
 * Verifies a JWT.
 * @param {string} token The JWT to verify.
 * @param {object} [options={}] Additional JWT verify options.
 * @param {string} options.host The host name.
 * @param {string} options.path The path name.
 * @returns {object} The decoded payload.
 * @throws {jwt.JsonWebTokenError} If the token is invalid or expired.
 * @memberof Auth
 */
function jwtVerify(token, options = { host: '', path: '' }) {
  try {
    const { issuer, audience } = jwtIssuerAudienceFactory(options);
    const verifyOptions = {
      algorithms: [config.jwtAlgorithm],
      issuer,
      audience,
    };
    return jwt.verify(token, process.env.JWT_SECRET, verifyOptions);
  } catch (err) {
    throw err;
  }
}

// ---------- Request helpers ----------
/**
 * Extracts the Bearer token from the request headers.
 * @param {import('express').Request} req The Express request object.
 * @returns {string} The token, or an empty string if not found.
 * @memberof Auth
 */
const getBearerToken = (req) => {
  const header = String(req.headers['authorization'] || req.headers['Authorization'] || '');
  if (header.startsWith('Bearer ')) return header.slice(7).trim();
  return '';
};

/**
 * Whether a bearer token is this deployment's cross-domain service key: the credential one
 * domain presents to another for a cross-domain write. Compared in constant time; an unset key
 * never matches.
 * @param {string} token - Bearer token of the request.
 * @returns {boolean}
 * @memberof Auth
 */
const isServiceKey = (token) => {
  const serviceKey = process.env.DOMAIN_API_SERVICE_KEY || '';
  if (!serviceKey || !token || token.length !== serviceKey.length) return false;
  return crypto.timingSafeEqual(Buffer.from(token), Buffer.from(serviceKey));
};

/**
 * The principal a service-key request acts as: a moderator of this host, named by the domain
 * that sent the write. Never a user record, never a session.
 * @param {import('express').Request} req The Express request object.
 * @param {{host:string,path:string}} options - Host context.
 * @returns {{_id:string,role:string,username:string,host:string,path:string,service:true}}
 * @memberof Auth
 */
const servicePrincipal = (req, options) => {
  const origin = String(req.headers['x-domain-origin'] || 'service').replace(/[^a-z0-9.-]/gi, '');
  return {
    _id: `service:${origin}`,
    role: 'moderator',
    username: origin,
    host: options.host,
    path: options.path,
    service: true,
  };
};

/**
 * Checks if the request is a refresh token request.
 * @param {import('express').Request} req The Express request object.
 * @returns {boolean} True if the request is a refresh token request, false otherwise.
 * @memberof Auth
 */
const isRefreshTokenReq = (req) => req.method === 'GET' && req.params.id === 'auth';

// ---------- Middleware ----------
/**
 * Creates a middleware to authenticate requests using a JWT Bearer token.
 * @param {object} options The options object.
 * @param {string} options.host The host name.
 * @param {string} options.path The path name.
 * @returns {function} The middleware function.
 * @memberof Auth
 */
const authMiddlewareFactory = (options = { host: '', path: '' }) => {
  /**
   * Express middleware to authenticate requests using a JWT Bearer token.
   * @param {import('express').Request} req The Express request object.
   * @param {import('express').Response} res The Express response object.
   * @param {import('express').NextFunction} next The next middleware function.
   * @memberof Auth
   */
  const authMiddleware = async (req, res, next) => {
    try {
      const token = getBearerToken(req);
      if (!token) return res.status(401).json({ status: 'error', message: 'unauthorized: token missing' });

      if (isServiceKey(token)) {
        req.auth = { user: servicePrincipal(req, options) };
        return next();
      }

      const payload = jwtVerify(token, options);

      // Validate IP and User-Agent to mitigate token theft
      if (payload.ip && payload.ip !== req.ip) {
        logger.warn(`IP mismatch for ${payload._id}: jwt(${payload.ip}) !== req(${req.ip})`);
        return res.status(401).json({ status: 'error', message: 'unauthorized: ip mismatch' });
      }

      if (payload.userAgent && payload.userAgent !== req.headers['user-agent']) {
        logger.warn(`UA mismatch for ${payload._id}`);
        return res.status(401).json({ status: 'error', message: 'unauthorized device' });
      }

      // A token answers only on the host path that signed it, and its session lives in that database.
      if (payload.host !== options.host || payload.path !== options.path) {
        logger.warn(`Host or path mismatch for ${payload._id}`);
        return res.status(401).json({ status: 'error', message: 'unauthorized: host or path mismatch' });
      }

      // Non-guest verify session exists
      if (payload.jwtid && payload.role !== 'guest') {
        const User = DataBaseProviderService.getModel('user', options);
        const user = await User.findOne({ _id: payload._id, 'activeSessions._id': payload.jwtid }).lean();

        if (!user) {
          return res.status(401).json({ status: 'error', message: 'unauthorized: invalid session' });
        }
        const session = user.activeSessions.find((s) => s._id.toString() === payload.jwtid);

        if (!session) {
          return res.status(401).json({ status: 'error', message: 'unauthorized: invalid session' });
        }

        // check session ip
        if (session.ip !== req.ip) {
          logger.warn(`IP mismatch for ${payload._id}: jwt(${session.ip}) !== req(${req.ip})`);
          return res.status(401).json({ status: 'error', message: 'unauthorized: ip mismatch' });
        }

        // check session userAgent
        if (session.userAgent !== req.headers['user-agent']) {
          logger.warn(`UA mismatch for ${payload._id}`);
          return res.status(401).json({ status: 'error', message: 'unauthorized device' });
        }

        // compare payload host and path with session host and path
        if (payload.host !== session.host || payload.path !== session.path) {
          logger.warn(`Host or path mismatch for ${payload._id}`);
          return res.status(401).json({ status: 'error', message: 'unauthorized: host or path mismatch' });
        }

        const restriction = restrictionOf(user);
        if (restriction) return res.status(403).json({ status: 'error', message: restrictionMessage(restriction) });

        if (!isRefreshTokenReq(req) && session.expiresAt < new Date()) {
          return res.status(401).json({ status: 'error', message: 'unauthorized: session expired' });
        }
      }

      req.auth = { user: payload };
      return next();
    } catch (err) {
      logger.warn('authMiddleware error', err && err.message);
      return res.status(401).json({ status: 'error', message: 'unauthorized' });
    }
  };
  return documented(authMiddleware, AUTH_CONTRIBUTION);
};

/**
 * Express middleware to guard routes for admin users.
 * @param {import('express').Request} req The Express request object.
 * @param {import('express').Response} res The Express response object.
 * @param {import('express').NextFunction} next The next middleware function.
 * @memberof Auth
 */
const adminGuard = documented((req, res, next) => {
  try {
    if (!req.auth || !commonAdminGuard(req.auth.user.role))
      return res.status(403).json({ status: 'error', message: 'Insufficient permission' });
    return next();
  } catch (err) {
    logger.error(err);
    return res.status(400).json({ status: 'error', message: 'bad request' });
  }
}, roleContribution('admin'));
/**
 * Express middleware to guard routes for moderator or admin users.
 * @param {import('express').Request} req The Express request object.
 * @param {import('express').Response} res The Express response object.
 * @param {import('express').NextFunction} next The next middleware function.
 * @memberof Auth
 */
const moderatorGuard = documented((req, res, next) => {
  try {
    if (!req.auth || !commonModeratorGuard(req.auth.user.role))
      return res.status(403).json({ status: 'error', message: 'Insufficient permission' });
    return next();
  } catch (err) {
    logger.error(err);
    return res.status(400).json({ status: 'error', message: 'bad request' });
  }
}, roleContribution('moderator'));
/**
 * Express middleware to guard routes for authenticated users (any non-guest role).
 * @param {import('express').Request} req The Express request object.
 * @param {import('express').Response} res The Express response object.
 * @param {import('express').NextFunction} next The next middleware function.
 * @memberof Auth
 */
const userGuard = documented((req, res, next) => {
  try {
    if (!req.auth || !commonUserGuard(req.auth.user.role))
      return res.status(403).json({ status: 'error', message: 'Insufficient permission' });
    return next();
  } catch (err) {
    logger.error(err);
    return res.status(400).json({ status: 'error', message: 'bad request' });
  }
}, roleContribution('user'));

/**
 * The authentication service of one host path, as an API module receives it: the token check, and
 * each role check after it.
 * @param {{host:string, path:string}} identity - The host path.
 * @param {import('express').RequestHandler} [authenticate] - The token check; {@link authMiddlewareFactory} by default.
 * @returns {import('../../../api/types.js').ApiAuthService}
 * @memberof Auth
 */
const authServiceFactory = (identity, authenticate = authMiddlewareFactory(identity)) =>
  Object.freeze({
    authenticate,
    requireUser: Object.freeze([authenticate, userGuard]),
    requireModerator: Object.freeze([authenticate, moderatorGuard]),
    requireAdmin: Object.freeze([authenticate, adminGuard]),
  });

/**
 * Object-level authorization: the owner of a resource or an admin acts on it; everyone else is
 * refused. The owner is whatever principal stored the resource: a user of this host, or a
 * domain that wrote with the service key.
 * @param {{_id:string,role:string}} user - `req.auth.user`.
 * @param {*} ownerId - The resource's owner reference.
 * @throws {Error} `status` 403.
 * @memberof Auth
 */
const assertOwnerOrAdmin = (user, ownerId) => {
  if (user?.role === 'admin') return;
  if (ownerId && user?._id && String(ownerId) === String(user._id)) return;
  throw Object.assign(new Error('Insufficient permission'), { status: 403 });
};

// ---------- Password validation middleware (server-side) ----------
/**
 * Validates the password from the request body.
 * @param {import('express').Request} req The Express request object.
 * @returns {{status: 'success'}|{status: 'error', message: string}} Validation result.
 * @memberof Auth
 */
const validatePasswordMiddleware = (req) => {
  const errors = req.body && 'password' in req.body ? validatePassword(req.body.password) : [];
  if (errors.length) {
    return { status: 'error', message: 'Password: ' + errors.map((e) => e[req.lang] || e.en || e).join(', ') };
  }
  return { status: 'success' };
};

// ---------- Session & Refresh token management ----------

/**
 * Attributes of the refresh token cookie: host-only (no `Domain`), HttpOnly, on the whole host.
 * A secure request gets `SameSite=None`, which needs `Secure`; any other gets `Lax`.
 * @param {import('express').Request} req The Express request object.
 * @returns {object} Cookie options.
 * @memberof Auth
 */
const cookieOptionsFactory = (req) => {
  // Behind a proxy the scheme the client used is in X-Forwarded-Proto.
  const forwardedProto = (req.headers && req.headers['x-forwarded-proto']) || '';
  const reqIsSecure = Boolean(req.secure || forwardedProto.split(',')[0] === 'https');
  const secure = process.env.NODE_ENV === 'production' ? reqIsSecure : req.protocol === 'https';
  return {
    httpOnly: true,
    secure,
    sameSite: secure ? 'None' : 'Lax',
    path: '/',
    maxAge: parseInt(process.env.ACCESS_EXPIRE_MINUTES) * 60 * 1000,
  };
};

/**
 * Removes the refresh token cookie with the attributes it was set with.
 * @param {import('express').Request} req The Express request object.
 * @param {import('express').Response} res The Express response object.
 * @returns {void}
 * @memberof Auth
 */
const clearRefreshCookie = (req, res) => res.clearCookie('refreshToken', cookieOptionsFactory(req));

/**
 * Refuses a cross-origin call that the refresh cookie authenticates. Its `Origin` must be the host
 * itself or an allowed origin of the host. A call without `Origin` is no cross-origin browser call.
 * @param {import('express').Request} req The Express request object.
 * @param {string[]} [origins] Allowed origins of the host.
 * @returns {void}
 * @throws {Error} With status 403 for any other origin.
 * @memberof Auth
 */
const assertCookieOrigin = (req, origins = []) => {
  const origin = req.headers?.origin;
  if (!origin || origins.includes(origin) || URL.parse(origin)?.host === req.get('host')) return;
  throw Object.assign(new Error('Origin not allowed'), { status: 403, expected: true });
};

/**
 * Create session and set refresh cookie. Rotating and hashed stored token. An account under a
 * restriction gets none.
 * @param {object} user The user object.
 * @param {import('mongoose').Model} User The Mongoose User model.
 * @param {import('express').Request} req The Express request object.
 * @param {import('express').Response} res The Express response object.
 * @param {object} options Additional options.
 * @param {string} options.host The host name.
 * @param {string} options.path The path name.
 * @returns {Promise<{jwtid: string}>} The session ID.
 * @throws {Error} 403 while the account is under a restriction.
 * @memberof Auth
 */
async function createSessionAndUserToken(user, User, req, res, options = { host: '', path: '' }) {
  const restriction = restrictionOf(await User.findById(user._id, { restriction: 1 }).lean());
  if (restriction) throw Object.assign(new Error(restrictionMessage(restriction)), { status: 403 });
  const refreshToken = generateRandomHex();
  const now = Date.now();
  const expiresAt = new Date(now + minutes('REFRESH_EXPIRE_MINUTES'));

  const newSession = {
    tokenHash: hashToken(refreshToken),
    ip: req.ip,
    userAgent: req.headers['user-agent'],
    host: options.host,
    path: options.path,
    createdAt: new Date(now),
    expiresAt,
  };

  // Drop the sessions idle past their cookie life, then keep the newest maxActiveSessions.
  await User.updateOne(
    { _id: user._id },
    {
      $pull: {
        activeSessions: { expiresAt: { $lt: new Date(now - sessionIdleLimit() + minutes('REFRESH_EXPIRE_MINUTES')) } },
      },
    },
  );
  const updatedUser = await User.findByIdAndUpdate(
    user._id,
    { $push: { activeSessions: { $each: [newSession], $slice: -config.maxActiveSessions } } },
    { returnDocument: 'after' },
  );
  const session = updatedUser.activeSessions[updatedUser.activeSessions.length - 1];
  const jwtid = session._id.toString();

  // Secure cookie settings
  res.cookie('refreshToken', refreshToken, cookieOptionsFactory(req));

  return { jwtid };
}

/**
 * Opens a session for a user and signs its access token.
 * @param {object} user The user object.
 * @param {import('mongoose').Model} User The Mongoose User model.
 * @param {import('express').Request} req The Express request object.
 * @param {import('express').Response} res The Express response object.
 * @param {object} options Additional options.
 * @param {string} options.host The host name.
 * @param {string} options.path The path name.
 * @returns {Promise<string>} The access token.
 * @memberof Auth
 */
async function signSessionToken(user, User, req, res, options = { host: '', path: '' }) {
  const { jwtid } = await createSessionAndUserToken(user, User, req, res, options);
  return jwtSign(
    UserDto.auth.payload(user, jwtid, req.ip, req.headers['user-agent'], options.host, options.path),
    options,
  );
}

/**
 * The user and the session of the refresh cookie of a request, or null. Only the hash of a refresh
 * token is stored.
 * @param {import('mongoose').Model} User The Mongoose User model.
 * @param {import('express').Request} req The Express request object.
 * @returns {Promise<{user: object, session: object}|null>}
 * @memberof Auth
 */
async function findCookieSession(User, req) {
  const refreshToken = req.cookies?.refreshToken;
  if (!refreshToken) return null;
  const tokenHash = hashToken(refreshToken);
  const user = await User.findOne({ 'activeSessions.tokenHash': tokenHash });
  const session = user?.activeSessions.find((s) => s.tokenHash === tokenHash);
  return session ? { user, session } : null;
}

/**
 * Removes a session by its ID for a given user.
 * @param {import('mongoose').Model} User The Mongoose User model.
 * @param {string} userId The ID of the user.
 * @param {string} sessionId The ID of the session to remove.
 * @returns {Promise<void>}
 * @memberof Auth
 */
async function removeSession(User, userId, sessionId) {
  return await User.updateOne({ _id: userId }, { $pull: { activeSessions: { _id: sessionId } } });
}

/**
 * Logs out a user session by removing it from the database and clearing the refresh token cookie.
 * @param {import('mongoose').Model} User The Mongoose User model.
 * @param {import('express').Request} req The Express request object.
 * @param {import('express').Response} res The Express response object.
 * @param {{origins?: string[]}} [options] The API context: the allowed origins of the host.
 * @returns {Promise<boolean>} True if a session was found and removed, false otherwise.
 * @throws {Error} With status 403 for a foreign origin.
 * @memberof Auth
 */
async function logoutSession(User, req, res, options = {}) {
  assertCookieOrigin(req, options.origins);
  const found = await findCookieSession(User, req);
  if (!found) return false;
  const result = await removeSession(User, found.user._id, found.session._id);
  clearRefreshCookie(req, res);
  return result.modifiedCount > 0;
}

/**
 * Create user and immediate session + access token
 * @param {import('express').Request} req The Express request object.
 * @param {import('express').Response} res The Express response object.
 * @param {import('mongoose').Model} User The Mongoose User model.
 * @param {object} [options={}] Additional options.
 * @param {string} options.host The host name.
 * @param {string} options.path The path name.
 * @returns {Promise<{token: string, user: object}>} The access token and user object.
 * @throws {Error} If password validation fails.
 * @memberof Auth
 */
async function createUserAndSession(req, res, User, options = { host: '', path: '' }) {
  // The schema admits a provider-only account; a local account always has a password.
  if (typeof req.body.password !== 'string') throw new Error('Password is required');
  const pwdCheck = validatePasswordMiddleware(req);
  if (pwdCheck.status === 'error') throw new Error(pwdCheck.message);

  req.body.password = await hashPassword(req.body.password);
  req.body.role = req.body.role === 'guest' ? 'guest' : 'user';

  const saved = await new User(req.body).save().catch((error) => {
    throw uniqueConflict(error);
  });
  const user = await User.findOne({ _id: saved._id }).select(UserDto.select.get());

  return { token: await signSessionToken(user, User, req, res, options), user };
}

/**
 * Refresh session and rotate refresh token.
 * Detect token reuse: if a refresh token is presented but not found, consider
 * it a possible theft and revoke all sessions for that user.
 * @param {import('express').Request} req The Express request object.
 * @param {import('express').Response} res The Express response object.
 * @param {import('mongoose').Model} User The Mongoose User model.
 * @param {object} options Additional options.
 * @param {string} options.host The host name.
 * @param {string} options.path The path name.
 * @param {string[]} [options.origins] The allowed origins of the host.
 * @returns {Promise<{token: string}>} The new access token.
 * @throws {Error} If the origin is foreign, or the refresh token is missing, invalid, or expired.
 * @memberof Auth
 */
async function refreshSessionAndToken(req, res, User, options = { host: '', path: '' }) {
  assertCookieOrigin(req, options.origins);
  if (!req.cookies?.refreshToken) throw new Error('Refresh token missing');

  const found = await findCookieSession(User, req);
  if (!found) {
    // TODO: on cors requests, this will throw an error, because the cookie is not sent.
    logger.warn('Refresh token reuse or invalid token detected');
    clearRefreshCookie(req, res);
    throw new Error('Invalid refresh token');
  }
  const { user, session } = found;

  const restriction = restrictionOf(user);
  if (restriction) {
    await removeSession(User, user._id, session._id);
    clearRefreshCookie(req, res);
    throw Object.assign(new Error(restrictionMessage(restriction)), { status: 403 });
  }

  // A session idle past the life of its cookie is over, whatever cookie a client still presents.
  if (Date.now() - lastRefreshOf(session) > sessionIdleLimit()) {
    await removeSession(User, user._id, session._id);
    clearRefreshCookie(req, res);
    throw new Error('Refresh token expired');
  }

  // Rotate: a new token, of which only the hash is stored.
  const refreshToken = generateRandomHex();
  session.tokenHash = hashToken(refreshToken);
  session.expiresAt = new Date(Date.now() + minutes('REFRESH_EXPIRE_MINUTES'));
  session.ip = req.ip;
  session.userAgent = req.headers['user-agent'];
  await user.save({ validateBeforeSave: false });

  logger.info(`Refreshed session ${session._id} of user ${user._id}`);

  res.cookie('refreshToken', refreshToken, cookieOptionsFactory(req));

  return jwtSign(
    UserDto.auth.payload(user, session._id.toString(), req.ip, req.headers['user-agent'], options.host, options.path),
    options,
  );
}

// ---------- Security middleware composition ----------
/**
 * Applies a set of security-related middleware to an Express app.
 * @param {import('express').Application} app The Express application.
 * @param {object} [opts={}] Options for security middleware.
 * @param {string[]} opts.origin Allowed origins for CORS.
 * @param {object} opts.rate Rate limiting options for `express-rate-limit`.
 * @param {object} opts.slowdown Slow down options for `express-slow-down`.
 * @param {object} opts.cookie Cookie options.
 * @param {string[]} opts.frameAncestors Allowed frame ancestors for CSP.
 * @memberof Auth
 */
function applySecurity(app, opts = {}) {
  const {
    origin,
    rate = { windowMs: 15 * 60 * 1000, max: 500 },
    slowdown = { windowMs: 15 * 60 * 1000, delayAfter: 50, delayMs: () => 500 },
    cookie = { secure: process.env.NODE_ENV === 'production', sameSite: 'Strict' },
    frameAncestors = ["'self'"],
  } = opts;

  app.disable('x-powered-by');

  // Generate nonce per request and attach to res.locals for templates
  app.use((req, res, next) => {
    res.locals.nonce = crypto.randomBytes(16).toString('base64');
    next();
  });

  // Basic header hardening with Helmet
  app.use(
    helmet({
      // We'll customize CSP below because many apps need tailored directives
      crossOriginEmbedderPolicy: true,
      crossOriginOpenerPolicy: { policy: 'same-origin' },
      crossOriginResourcePolicy: { policy: 'same-origin' },
      originAgentCluster: false,
      // Permissions-Policy (formerly Feature-Policy) — limit powerful features
      permissionsPolicy: {
        // example: disable geolocation, camera, microphone, payment
        features: {
          fullscreen: ["'self'"],
          geolocation: [],
          camera: [],
          microphone: [],
          payment: [],
        },
      },
    }),
  );

  // Strict HSTS (only enable in production over TLS)
  // maxAge in seconds (e.g. 31536000 = 1 year). Use includeSubDomains and preload carefully.
  if (process.env.NODE_ENV === 'production') {
    app.use(
      helmet.hsts({
        maxAge: 31536000,
        includeSubDomains: true,
        preload: true,
      }),
    );
  }

  // Other helpful Helmet policies
  app.use(helmet.noSniff()); // X-Content-Type-Options: nosniff
  app.use(helmet.frameguard({ action: 'sameorigin' }));
  app.use(helmet.referrerPolicy({ policy: 'no-referrer-when-downgrade' }));

  // Content-Security-Policy: include nonce from res.locals
  // Note: We avoid 'unsafe-inline' on script/style. Use nonces or hashes.
  const httpDirective = process.env.NODE_ENV === 'production' ? 'https:' : 'http:';
  app.use(
    helmet.contentSecurityPolicy({
      useDefaults: true,
      directives: {
        defaultSrc: ["'self'"],
        baseUri: ["'self'"],
        fontSrc: ["'self'", httpDirective, 'data:'],
        frameAncestors: frameAncestors,
        imgSrc: ["'self'", 'data:', httpDirective, 'https:', 'blob:'],
        objectSrc: ["'none'"],
        // script-src and script-src-elem: use 'unsafe-inline' for swagger (no nonce, otherwise
        // the nonce causes 'unsafe-inline' to be ignored per CSP3 spec), nonce for everything else.
        scriptSrc: ["'self'", (req, res) => (res.locals.isSwagger ? "'unsafe-inline'" : `'nonce-${res.locals.nonce}'`)],
        scriptSrcElem: [
          "'self'",
          (req, res) => (res.locals.isSwagger ? "'unsafe-inline'" : `'nonce-${res.locals.nonce}'`),
        ],
        // style-src: avoid 'unsafe-inline' when possible; if you must inline styles,
        // use a nonce for them too (or hash).
        styleSrc: [
          "'self'",
          httpDirective,
          (req, res) => (res.locals.isSwagger ? "'unsafe-inline'" : `'nonce-${res.locals.nonce}'`),
        ],
        styleSrcAttr: [(req, res) => (res.locals.isSwagger ? "'unsafe-inline'" : "'none'")],
        // deny plugins
        objectSrc: ["'none'"],
      },
    }),
  );

  // CORS - be explicit. In production, pass allowed origin(s) as opts.origin
  app.use(
    cors({
      origin: origin || false,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      credentials: true,
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'withcredentials', 'credentials'],
      maxAge: 600,
    }),
  );
  logger.info('Cors origin', origin);
  if (!process.env.DISABLE_API_RATE_LIMIT) {
    // Rate limiting + slow down
    const limiter = rateLimit({
      windowMs: rate.windowMs,
      max: rate.max,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: 'Too many requests, please try again later.' },
    });
    app.use(limiter);

    const speedLimiter = slowDown({
      windowMs: slowdown.windowMs,
      delayAfter: slowdown.delayAfter,
      delayMs: () => slowdown.delayMs,
    });
    app.use(speedLimiter);
  }
  // Cookie parsing
  app.use(cookieParser(process.env.JWT_SECRET));
}

export {
  authMiddlewareFactory,
  authServiceFactory,
  hashPassword,
  verifyPassword,
  hashToken,
  jwtSign,
  jwtVerify,
  jwtSign as hashJWT,
  jwtVerify as verifyJWT,
  adminGuard,
  moderatorGuard,
  userGuard,
  assertOwnerOrAdmin,
  validatePasswordMiddleware,
  getBearerToken,
  generateRandomHex,
  isServiceKey,
  servicePrincipal,
  cookieOptionsFactory,
  clearRefreshCookie,
  assertCookieOrigin,
  createSessionAndUserToken,
  findCookieSession,
  signSessionToken,
  createUserAndSession,
  refreshSessionAndToken,
  logoutSession,
  removeSession,
  applySecurity,
  isRefreshTokenReq,
};
