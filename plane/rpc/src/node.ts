import { request as httpRequest, type IncomingMessage } from "node:http";

/**
 * Fetch-compatible transport backed directly by Node's built-in `http.request({ socketPath })`
 * for communicating with the local daemon over its UNIX domain socket without requiring undici.
 */
export function createUnixSocketFetch(
  socketPath: string,
  defaultToken?: string | (() => string | undefined),
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    const parsedUrl = new URL(request.url, "http://harness.unix");
    const path = `${parsedUrl.pathname}${parsedUrl.search}`;
    const headers: Record<string, string> = {};
    request.headers.forEach((value, key) => {
      headers[key] = value;
    });
    const token = typeof defaultToken === "function" ? defaultToken() : defaultToken;
    if (token !== undefined && token !== "" && headers.authorization === undefined) {
      headers.authorization = `Bearer ${token}`;
    }

    let bodyBuffer: Buffer | undefined;
    if (request.method !== "GET" && request.method !== "HEAD" && request.body !== null) {
      bodyBuffer = Buffer.from(await request.arrayBuffer());
      headers["content-length"] = String(bodyBuffer.byteLength);
    }

    return await new Promise<Response>((resolve, reject) => {
      const req = httpRequest(
        {
          socketPath,
          path,
          method: request.method,
          headers,
          signal: request.signal,
        },
        (res: IncomingMessage) => {
          const responseHeaders = new Headers();
          for (const [key, value] of Object.entries(res.headers)) {
            if (value === undefined) continue;
            if (Array.isArray(value)) {
              for (const item of value) responseHeaders.append(key, item);
            } else {
              responseHeaders.set(key, value);
            }
          }
          const status = res.statusCode ?? 500;
          const emptyBody = request.method === "HEAD" || status === 204 || status === 304;
          if (emptyBody) {
            res.resume();
            resolve(
              new Response(null, {
                status,
                statusText: res.statusMessage ?? "",
                headers: responseHeaders,
              }),
            );
            return;
          }

          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              res.on("data", (chunk: Buffer) => {
                controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
                if ((controller.desiredSize ?? 0) <= 0) {
                  res.pause();
                }
              });
              res.once("end", () => {
                controller.close();
              });
              res.once("error", (err) => {
                controller.error(err);
              });
            },
            pull() {
              res.resume();
            },
            cancel() {
              res.destroy();
            },
          });
          resolve(
            new Response(stream, {
              status,
              statusText: res.statusMessage ?? "",
              headers: responseHeaders,
            }),
          );
        },
      );

      req.once("error", reject);
      if (bodyBuffer !== undefined) {
        req.end(bodyBuffer);
      } else {
        req.end();
      }
    });
  };
}
