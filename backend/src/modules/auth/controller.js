import { authService } from './service.js';
import { formatUserDto } from './dtos.js';
import { env } from '../../config/env.js';

const AUTH_COOKIE_NAME = 'token';

const COOKIE_BASE_OPTIONS = {
  httpOnly: true,
  path: '/',
  sameSite: 'lax',
  secure: env.NODE_ENV === 'production',
};

// 24 hours in milliseconds (matching JWT_EXPIRES_IN default)
const COOKIE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export const authController = {
  /**
   * Handle POST /api/v1/auth/signup
   */
  async signup(req, res) {
    const { user, token } = await authService.signup(req.body);

    res.cookie(AUTH_COOKIE_NAME, token, {
      ...COOKIE_BASE_OPTIONS,
      maxAge: COOKIE_MAX_AGE_MS,
    });

    return res.status(201).json({
      user: formatUserDto(user),
    });
  },

  /**
   * Handle POST /api/v1/auth/signin
   */
  async signin(req, res) {
    const { user, token } = await authService.signin(req.body);

    res.cookie(AUTH_COOKIE_NAME, token, {
      ...COOKIE_BASE_OPTIONS,
      maxAge: COOKIE_MAX_AGE_MS,
    });

    return res.status(200).json({
      user: formatUserDto(user),
    });
  },

  /**
   * Handle POST /api/v1/auth/signout
   * Clears the HTTP-only authentication cookie using identical identifying attributes.
   */
  async signout(req, res) {
    res.clearCookie(AUTH_COOKIE_NAME, COOKIE_BASE_OPTIONS);
    return res.status(204).end();
  },

  /**
   * Handle GET /api/v1/auth/me
   * Returns current authenticated user details: { id, name, number }.
   */
  async me(req, res) {
    const user = await authService.me(req.user.id);
    return res.status(200).json({
      user: formatUserDto(user),
    });
  },
};
