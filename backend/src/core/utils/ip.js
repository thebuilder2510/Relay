import { env } from '../../config/env.js';

function normalizeIp(ip) {
  if (typeof ip === 'string' && ip.startsWith('::ffff:')) {
    return ip.slice(7);
  }
  return ip;
}

/**
 * Resolves the client IP address from a raw HTTP request.
 * Follows the approved trust-proxy configuration:
 * - When TRUST_PROXY is false, strictly uses the TCP remote socket address.
 * - When TRUST_PROXY is enabled/configured, respects X-Forwarded-For accordingly.
 * Never blindly trusts forwarded headers.
 *
 * @param {import('http').IncomingMessage} req - Raw HTTP request
 * @returns {string} Normalized client IP address
 */
export function getClientIp(req) {
  const remoteAddress = normalizeIp(req.socket?.remoteAddress || '127.0.0.1');

  if (!env.parsedTrustProxy) {
    return remoteAddress;
  }

  const forwardedFor = req.headers['x-forwarded-for'];
  if (!forwardedFor || typeof forwardedFor !== 'string') {
    return remoteAddress;
  }

  const ips = forwardedFor.split(',').map((ip) => ip.trim()).filter(Boolean);
  if (ips.length === 0) {
    return remoteAddress;
  }

  if (typeof env.parsedTrustProxy === 'number') {
    // Number of trusted hops from the right
    const index = Math.max(0, ips.length - env.parsedTrustProxy);
    return normalizeIp(ips[index] || remoteAddress);
  }

  // Boolean true: leftmost address represents client IP
  return normalizeIp(ips[0] || remoteAddress);
}
