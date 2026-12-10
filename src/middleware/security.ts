import crypto from 'crypto';
import { NextFunction, Request, Response } from 'express';
import { env } from '../config/env.js';

function timingSafeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Enforces API authentication on sensitive/mutating routes in production
 * (or whenever ENFORCE_API_AUTH=true).
 */
export function requireApiAuth(req: Request, res: Response, next: NextFunction): void {
  const enforce = env.NODE_ENV === 'production' || env.ENFORCE_API_AUTH === 'true';
  if (!enforce) {
    next();
    return;
  }

  const headerKey = req.header('x-api-key');
  const authHeader = req.header('authorization');
  const bearerToken = authHeader?.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : null;
  const supplied = headerKey ?? bearerToken;

  if (!supplied || !timingSafeEquals(supplied, env.INTERNAL_API_SECRET)) {
    res.status(401).json({ error: 'Unauthorized: valid API authentication token required.' });
    return;
  }

  next();
}

/**
 * Lightweight sliding-window rate limiter per IP for sensitive endpoints
 * (e.g., broker login, emergency stop, order placement).
 */
export function createRateLimiter(options: { windowMs: number; maxRequests: number }) {
  const hits = new Map<string, number[]>();

  return (req: Request, res: Response, next: NextFunction): void => {
    const ip = req.ip ?? req.socket.remoteAddress ?? 'unknown';
    const now = Date.now();
    const cutoff = now - options.windowMs;

    const recent = (hits.get(ip) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= options.maxRequests) {
      res.status(429).json({ error: 'Too many requests. Please retry after a short cooldown.' });
      return;
    }

    recent.push(now);
    hits.set(ip, recent);
    next();
  };
}
