import type { FastifyRequest, FastifyReply } from "fastify";

/**
 * preHandler that blocks unauthenticated requests.
 * - Browser navigations (Accept: text/html) redirect to /login.html.
 * - API/fetch calls return 401 JSON so apiFetch() can detect expired sessions.
 */
export async function requireAuth(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const userId = request.session.get("userId");

  if (!userId) {
    const accept = request.headers.accept ?? "";
    const isHtmlNav = accept.includes("text/html");
    if (isHtmlNav) {
      return reply.redirect("/login.html");
    } else {
      return reply.code(401).send({ error: "Unauthorized" });
    }
  }
}