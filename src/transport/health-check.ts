import type { IncomingMessage, ServerResponse } from "node:http";

export const HEALTH_CHECK_PATH = "/healthz";

const SERVED_METHODS: readonly string[] = ["GET", "HEAD"];
const STATUS_OK = 200;
const STATUS_METHOD_NOT_ALLOWED = 405;
const HEALTHY_BODY = JSON.stringify({ status: "ok" });
const HEALTHY_HEADERS = {
  "content-type": "application/json",
  "cache-control": "no-store",
  "content-length": Buffer.byteLength(HEALTHY_BODY),
};

export function answerHealthCheck(request: IncomingMessage, response: ServerResponse): void {
  if (!SERVED_METHODS.includes(request.method ?? "")) {
    response.writeHead(STATUS_METHOD_NOT_ALLOWED, { allow: SERVED_METHODS.join(", ") }).end();
    return;
  }
  response.writeHead(STATUS_OK, HEALTHY_HEADERS);
  if (request.method === "HEAD") {
    response.end();
    return;
  }
  response.end(HEALTHY_BODY);
}
