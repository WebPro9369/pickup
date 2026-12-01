import { LogController, type FastifyReply, type FastifyRequest, type FastifyServerOptions } from "fastify";

/**
 * How the service logs.
 *
 *   LOG=off           silence (the tests use this)
 *   LOG_FORMAT=json   one JSON object per line, with every structured field
 *   otherwise         short coloured lines for a human watching `bin/dev`
 *
 * The pretty format shows only the message, so log lines are written to read on
 * their own; the fields passed alongside them are there for `LOG_FORMAT=json`.
 * Set LOG_LEVEL=debug to see the quieter lines.
 */
export function loggerOptions(env: NodeJS.ProcessEnv): FastifyServerOptions["logger"] {
  if (env.LOG === "off") return false;

  const level = env.LOG_LEVEL ?? "info";
  if (env.LOG_FORMAT === "json") return { level };

  return {
    level,
    transport: {
      target: "pino-pretty",
      options: { translateTime: "HH:MM:ss", ignore: "pid,hostname,reqId", hideObject: true },
    },
  };
}

/** Replaces Fastify's "incoming request" / "request completed" pair with one line. */
export class RequestLogController extends LogController {
  override incomingRequest(): void {}

  override requestCompleted(error: Error | null | undefined, request: FastifyRequest, reply: FastifyReply): void {
    const line = `${request.method} ${request.url} -> ${reply.statusCode} (${Math.round(reply.elapsedTime)}ms)`;

    if (error) reply.log.error({ err: error }, line);
    else reply.log.info(line);
  }
}
