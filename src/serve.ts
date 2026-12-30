import { servableType } from "./content-types";
import { assertKey } from "./keys";
import type { ByteRange, Storage } from "./types";

export interface StorageHandlerOptions {
  /**
   * The path the store is served under, matching the store's
   * `publicBaseUrl`. Default `/storage/`.
   */
  prefix?: string;
  /**
   * Default `no-cache`: the browser keeps a copy but checks back, which is
   * right when a key can be overwritten. Pass
   * `public, max-age=31536000, immutable` only if every key is written once.
   */
  cacheControl?: string;
}

const refuse = (status: number, headers: Record<string, string> = {}) =>
  new Response(status === 405 ? "Method Not Allowed" : "Not Found", {
    status,
    headers: { "Cache-Control": "no-store", ...headers },
  });

/**
 * The key a request path names, or `null`. Each segment is decoded on its own,
 * so `%2F` cannot make a new segment and `%2E%2E` is still `..`, which
 * `assertKey` then refuses.
 */
const keyFromPath = (rest: string): string | null => {
  try {
    const key = rest
      .split("/")
      .map((segment) => {
        const decoded = decodeURIComponent(segment);
        if (decoded.includes("/")) throw new Error("encoded slash");
        return decoded;
      })
      .join("/");
    return assertKey(key);
  } catch {
    return null;
  }
};

/**
 * What a `Range` header asks for, as a range within an object of `size` bytes.
 * `null` means send the whole object: there is no header, it is malformed, or
 * it names several ranges, which a server may ignore. `"unsatisfiable"` is a
 * well-formed range with none of the object in it.
 */
const requestedRange = (
  header: string | null,
  size: number,
): ByteRange | "unsatisfiable" | null => {
  const match = /^bytes=[ \t]*(\d*)-(\d*)[ \t]*$/i.exec(header ?? "");
  if (!match) return null;
  const [, first, last] = match as unknown as [string, string, string];
  if (first === "") {
    if (last === "") return null;
    const length = Math.min(Number(last), size);
    return length === 0 ? "unsatisfiable" : { start: size - length, end: size };
  }
  const start = Number(first);
  if (last !== "" && Number(last) < start) return null;
  if (start >= size) return "unsatisfiable";
  return {
    start,
    end: last === "" ? size : Math.min(Number(last) + 1, size),
  };
};

/**
 * A route handler that serves a store, for development against the disk
 * driver: `(req) => Response | null`. It answers `null` for any path outside
 * `prefix`, so it slots in front of an app's own fallback.
 *
 * Under the prefix it only ever answers with the object or a refusal: a path
 * that would leave the store, a key whose extension is not in
 * `SERVABLE_TYPES` (no SVG, HTML or script, ever) and a missing object are all
 * the same 404, so the response says nothing about what exists. The
 * `Content-Type` comes from the allowlist by extension, never from what the
 * object was stored with.
 *
 * A single byte range is answered with a 206, read from the store as only that
 * part. Safari won't play a video without it, and no browser can skip through
 * one.
 *
 * It does no access control. Anything under the prefix is public to whoever
 * can reach the app.
 */
export const createStorageHandler = (
  storage: Storage,
  options: StorageHandlerOptions = {},
): ((req: Request) => Promise<Response | null>) => {
  const trimmed = (options.prefix ?? "/storage/").replace(/^\/+|\/+$/g, "");
  const prefix = trimmed ? `/${trimmed}/` : "/";
  const cacheControl = options.cacheControl ?? "no-cache";

  return async (req) => {
    const { pathname } = new URL(req.url);
    if (!pathname.startsWith(prefix)) return null;
    if (req.method !== "GET" && req.method !== "HEAD") {
      return refuse(405, { Allow: "GET, HEAD" });
    }

    const key = keyFromPath(pathname.slice(prefix.length));
    if (key === null) return refuse(404);
    const servable = servableType(key);
    if (servable === null) return refuse(404);

    const file = await storage.get(key);
    if (file === null) return refuse(404);

    const headers: Record<string, string> = {
      "Content-Type": servable.type,
      "Content-Length": String(file.size),
      "Accept-Ranges": "bytes",
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff",
    };
    if (servable.download) {
      const name = key.slice(key.lastIndexOf("/") + 1);
      headers["Content-Disposition"] =
        `attachment; filename*=UTF-8''${encodeURIComponent(name)}`;
    }

    // No validator is ever sent, so an `If-Range` can't match: send it all.
    const range = req.headers.has("If-Range")
      ? null
      : requestedRange(req.headers.get("Range"), file.size);
    if (range === "unsatisfiable") {
      return new Response("Range Not Satisfiable", {
        status: 416,
        headers: {
          "Cache-Control": "no-store",
          "Content-Range": `bytes */${file.size}`,
        },
      });
    }
    if (range) {
      headers["Content-Range"] =
        `bytes ${range.start}-${range.end - 1}/${file.size}`;
      headers["Content-Length"] = String(range.end - range.start);
    }
    return new Response(
      req.method === "HEAD" ? null : file.stream(range ?? undefined),
      { status: range ? 206 : 200, headers },
    );
  };
};
