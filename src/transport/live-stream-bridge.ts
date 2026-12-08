import type { McpHandlerRequestOptions, McpHttpHandler } from "@modelcontextprotocol/server";
import type { LiveResourceHub } from "../resources/live-resources.js";

const EVENT_STREAM_MIME = "text/event-stream";
const HTTP_OK = 200;

function extractListenUris(parsedBody: unknown): string[] {
  if (parsedBody === null || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
    return [];
  }
  const record = parsedBody as {
    method?: unknown;
    params?: { notifications?: { resourceSubscriptions?: unknown } };
  };
  if (record.method !== "subscriptions/listen") {
    return [];
  }
  const raw = record.params?.notifications?.resourceSubscriptions;
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter((uri): uri is string => typeof uri === "string");
}

function wrapStreamWithRelease(
  body: ReadableStream<Uint8Array>,
  release: () => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          release();
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        release();
        throw error;
      }
    },
    async cancel(reason) {
      release();
      await reader.cancel(reason);
    },
  });
}

async function resolveListenBody(
  request: Request,
  options?: McpHandlerRequestOptions,
): Promise<unknown> {
  if (options?.parsedBody !== undefined) {
    return options.parsedBody;
  }
  if (request.method.toUpperCase() !== "POST") {
    return undefined;
  }
  try {
    return await request.clone().json();
  } catch {
    return undefined;
  }
}

function attachStreamLifecycle(input: {
  request: Request;
  response: Response;
  uris: string[];
  liveHub: LiveResourceHub;
}): Response {
  const releases = input.uris.map((uri) => input.liveHub.acquireIfSupported(uri));
  let released = false;
  const releaseAll = () => {
    if (released) {
      return;
    }
    released = true;
    input.request.signal.removeEventListener("abort", releaseAll);
    for (const release of releases) {
      release();
    }
  };
  if (input.request.signal.aborted) {
    releaseAll();
  } else {
    input.request.signal.addEventListener("abort", releaseAll, { once: true });
  }
  const wrappedBody = wrapStreamWithRelease(
    input.response.body as ReadableStream<Uint8Array>,
    releaseAll,
  );
  return new Response(wrappedBody, {
    status: input.response.status,
    statusText: input.response.statusText,
    headers: input.response.headers,
  });
}

/**
 * Wraps an HTTP MCP handler so every accepted `subscriptions/listen` SSE stream
 * acquires ref-counted upstream subscriptions on `liveHub` and releases them
 * when the stream closes or the client disconnects.
 *
 * @param handler - Inner SDK HTTP handler created by `createMcpHandler`.
 * @param liveHub - Optional shared upstream subscription hub.
 * @returns The wrapped `McpHttpHandler`.
 */
export function wrapHandlerWithLiveHub(
  handler: McpHttpHandler,
  liveHub?: LiveResourceHub,
): McpHttpHandler {
  if (!liveHub) {
    return handler;
  }
  return {
    ...handler,
    fetch: async (request: Request, options?: McpHandlerRequestOptions): Promise<Response> => {
      const uris = extractListenUris(await resolveListenBody(request, options));
      const response = await handler.fetch(request, options);
      const isSse =
        response.status === HTTP_OK &&
        response.body !== null &&
        (response.headers.get("content-type")?.includes(EVENT_STREAM_MIME) ?? false);
      if (!isSse || uris.length === 0) {
        return response;
      }
      return attachStreamLifecycle({ request, response, uris, liveHub });
    },
  };
}
