import "../types";
import type { FastifyRequest } from "fastify";

/** Extracts the authenticated user's ID from the session. */
export function userId(req: FastifyRequest): number {
  return req.session.get("userId") as number;
}

/** Current time as a Unix timestamp (seconds). */
export function nowTs(): number {
  return Math.floor(Date.now() / 1000);
}

/** Returns [start, end] Unix timestamps for a given UTC year+month (0-indexed). */
export function monthBounds(year: number, month: number): [number, number] {
  const start = Date.UTC(year, month, 1) / 1000;
  const end   = Date.UTC(year, month + 1, 1) / 1000 - 1;
  return [start, end];
}
