import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

const DEFAULT_UPSTREAM_ORIGIN = "https://web-sandbox.oaiusercontent.com";
const ASSET_PATH_PATTERN =
  /^\/assets\/[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*\.(?:js|css)$/;

const DEFAULT_DOC_TTL_MS = 10 * 60 * 1000;
const DEFAULT_ASSET_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_STALE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 15_000;
const MAX_MEMORY_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_MEMORY_CACHE_ENTRIES = 128;
const MAX_RESOURCE_BYTES = 8 * 1024 * 1024;

const PRELOAD_SCRIPT_TAG = '<script type="module" src="./assets/preload.js"></script>';

export type VisualizationSandbox = {
  appOrigins: readonly URL[];
  allowedOrigins: ReadonlySet<string>;
  sandboxOrigin: URL;
  inlineConfigScript: string;
  isSandboxHost: (rawHost: string | undefined) => boolean;
  isAllowedAppOrigin: (origin: string | undefined) => boolean;
  injectIntoIndexHtml: (html: string) => string;
};

export type VisualizationSandboxOptions = {
  env?: Record<string, string | undefined>;
  upstreamOrigin?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  docTtlMs?: number;
  assetTtlMs?: number;
  staleMaxAgeMs?: number;
  upstreamTimeoutMs?: number;
  cacheDir?: string | null;
};

type CachedResource = {
  pathname: string;
  body: Buffer;
  etag: string;
  fetchedAt: number;
  expiresAt: number;
};

type DiskCacheMetadata = {
  pathname: string;
  etag: string;
  fetchedAt: number;
  expiresAt: number;
  size: number;
};

type FetchResourceResult =
  | { status: 200; entry: CachedResource }
  | { status: 404 }
  | { status: 502 };

export function parseVisualizationOrigin(value: string, name: string): URL {
  const trimmed = value.trim();
  const url = URL.parse(trimmed);
  const loopback =
    url != null && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    !url ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      `${name} must be an HTTPS origin (HTTP is allowed on loopback)`,
    );
  }
  return url;
}

export function parseVisualizationOriginList(
  rawValue: string | undefined,
  name: string,
): URL[] {
  if (!rawValue) {
    return [];
  }
  const origins: URL[] = [];
  const seen = new Set<string>();
  for (const part of rawValue.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) {
      continue;
    }
    const parsed = parseVisualizationOrigin(trimmed, name);
    if (!seen.has(parsed.origin)) {
      seen.add(parsed.origin);
      origins.push(parsed);
    }
  }
  return origins;
}

export function normalizeHostHeader(
  rawHost: string | undefined,
  protocol: string,
): string | null {
  if (!rawHost) {
    return null;
  }
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed || /[\s/?#@\\]/.test(trimmed)) {
    return null;
  }
  const parsed = URL.parse(`${protocol}//${trimmed}`);
  if (
    !parsed ||
    parsed.pathname !== "/" ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    return null;
  }
  return parsed.host;
}

export function buildInlineConfigScript(
  appOrigins: readonly URL[],
  sandboxOrigin: URL,
): string {
  const serializedOrigins = JSON.stringify(
    appOrigins.map((origin) => origin.origin),
  ).replace(/</g, "\\u003c");
  const serializedSandbox = JSON.stringify(sandboxOrigin.origin).replace(
    /</g,
    "\\u003c",
  );
  return `<script>if(${serializedOrigins}.includes(location.origin))window.__CODEX_WEB_VISUALIZATION_SANDBOX_ORIGIN__=${serializedSandbox};</script>`;
}

export function injectInlineConfigIntoHtml(
  html: string,
  inlineConfigScript: string,
): string {
  if (html.includes(PRELOAD_SCRIPT_TAG)) {
    return html.replace(
      PRELOAD_SCRIPT_TAG,
      `${inlineConfigScript}\n    ${PRELOAD_SCRIPT_TAG}`,
    );
  }
  if (html.includes("</head>")) {
    return html.replace("</head>", `    ${inlineConfigScript}\n  </head>`);
  }
  return `${inlineConfigScript}\n${html}`;
}

export function resolveVisualizationSandboxConfig(
  env: Record<string, string | undefined> = process.env,
): VisualizationSandbox | undefined {
  const rawSandbox = env["CODEX_WEB_VISUALIZATION_SANDBOX_ORIGIN"]?.trim();
  if (!rawSandbox) {
    return undefined;
  }

  const sandboxOrigin = parseVisualizationOrigin(
    rawSandbox,
    "CODEX_WEB_VISUALIZATION_SANDBOX_ORIGIN",
  );

  const appOrigins: URL[] = [];
  const allowedOrigins = new Set<string>();
  for (const origin of [
    ...parseVisualizationOriginList(
      env["CODEX_WEB_PUBLIC_ORIGIN"],
      "CODEX_WEB_PUBLIC_ORIGIN",
    ),
    ...parseVisualizationOriginList(
      env["CODEX_WEB_ALLOWED_ORIGINS"],
      "CODEX_WEB_ALLOWED_ORIGINS",
    ),
  ]) {
    if (!allowedOrigins.has(origin.origin)) {
      allowedOrigins.add(origin.origin);
      appOrigins.push(origin);
    }
  }

  if (appOrigins.length === 0) {
    throw new Error(
      "CODEX_WEB_PUBLIC_ORIGIN (or CODEX_WEB_ALLOWED_ORIGINS) must be set when CODEX_WEB_VISUALIZATION_SANDBOX_ORIGIN is configured",
    );
  }

  const sandboxHostname = sandboxOrigin.hostname.toLowerCase();
  for (const appOrigin of appOrigins) {
    if (appOrigin.hostname.toLowerCase() === sandboxHostname) {
      throw new Error("The visualization sandbox requires a separate hostname");
    }
  }

  const inlineConfigScript = buildInlineConfigScript(appOrigins, sandboxOrigin);
  const sandboxHost = sandboxOrigin.host;
  const sandboxProtocol = sandboxOrigin.protocol;

  return {
    appOrigins,
    allowedOrigins,
    sandboxOrigin,
    inlineConfigScript,
    isSandboxHost(rawHost: string | undefined): boolean {
      return normalizeHostHeader(rawHost, sandboxProtocol) === sandboxHost;
    },
    isAllowedAppOrigin(origin: string | undefined): boolean {
      return origin != null && allowedOrigins.has(origin);
    },
    injectIntoIndexHtml(html: string): string {
      return injectInlineConfigIntoHtml(html, inlineConfigScript);
    },
  };
}

function resolveDiskCacheDir(
  env: Record<string, string | undefined>,
  explicitCacheDir: string | null | undefined,
): string | null {
  if (explicitCacheDir !== undefined) {
    return explicitCacheDir;
  }
  const configured = env["CODEX_WEB_VISUALIZATION_SANDBOX_CACHE_DIR"]?.trim();
  if (configured) {
    if (/^(?:off|none|false|0)$/i.test(configured)) {
      return null;
    }
    return path.resolve(configured);
  }
  const sharedCacheDir = env["CODEX_WEB_CACHE_DIR"]?.trim();
  if (sharedCacheDir) {
    return path.resolve(sharedCacheDir, "visualization-sandbox");
  }
  return path.join(os.tmpdir(), "codex-web-visualization-sandbox-cache");
}

function computeResourceKey(pathname: string): string {
  return createHash("sha256").update(pathname).digest("hex");
}

function computeResourceEtag(body: Buffer): string {
  const hash = createHash("sha256").update(body).digest("hex").slice(0, 24);
  return `"vis-${hash}"`;
}

function matchesIfNoneMatch(
  headerValue: string | string[] | undefined,
  etag: string,
): boolean {
  if (!headerValue) {
    return false;
  }
  const raw = Array.isArray(headerValue) ? headerValue.join(",") : headerValue;
  const normalizedTarget = etag.replace(/^W\//, "");
  for (const part of raw.split(",")) {
    const candidate = part.trim();
    if (
      candidate === "*" ||
      candidate === etag ||
      candidate.replace(/^W\//, "") === normalizedTarget
    ) {
      return true;
    }
  }
  return false;
}

async function readResponseBodyWithLimit(
  response: Response,
  maxBytes: number,
): Promise<Buffer> {
  if (response.body == null) {
    throw new Error("Upstream visualization sandbox response had no body");
  }
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body.cancel();
    throw new Error(
      `Upstream visualization sandbox response exceeded ${maxBytes} bytes`,
    );
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value) {
        continue;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        throw new Error(
          `Upstream visualization sandbox response exceeded ${maxBytes} bytes`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes);
}

export function registerVisualizationSandbox(
  app: FastifyInstance,
  options: VisualizationSandboxOptions = {},
): VisualizationSandbox | undefined {
  const env = options.env ?? process.env;
  const config = resolveVisualizationSandboxConfig(env);
  if (!config) {
    return undefined;
  }

  const upstreamOrigin = options.upstreamOrigin ?? DEFAULT_UPSTREAM_ORIGIN;
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => Date.now());
  const docTtlMs = options.docTtlMs ?? DEFAULT_DOC_TTL_MS;
  const assetTtlMs = options.assetTtlMs ?? DEFAULT_ASSET_TTL_MS;
  const staleMaxAgeMs = options.staleMaxAgeMs ?? DEFAULT_STALE_MAX_AGE_MS;
  const upstreamTimeoutMs =
    options.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
  const diskCacheDir = resolveDiskCacheDir(env, options.cacheDir);

  const memoryCache = new Map<string, CachedResource>();
  let memoryCacheBytes = 0;
  const inFlight = new Map<string, Promise<FetchResourceResult>>();

  const frameAncestors = config.appOrigins
    .map((origin) => origin.origin)
    .join(" ");
  const documentCsp = `frame-ancestors ${frameAncestors}; frame-src 'self' data: blob:; sandbox allow-scripts allow-same-origin; object-src 'none'; base-uri 'none'; form-action 'none'`;

  function putMemoryCache(entry: CachedResource): void {
    if (entry.body.length > MAX_MEMORY_CACHE_BYTES / 2) {
      return;
    }
    const existing = memoryCache.get(entry.pathname);
    if (existing) {
      memoryCacheBytes -= existing.body.length;
      memoryCache.delete(entry.pathname);
    }
    while (
      memoryCache.size > 0 &&
      (memoryCache.size >= MAX_MEMORY_CACHE_ENTRIES ||
        memoryCacheBytes + entry.body.length > MAX_MEMORY_CACHE_BYTES)
    ) {
      const oldestKey = memoryCache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      const oldest = memoryCache.get(oldestKey);
      memoryCache.delete(oldestKey);
      if (oldest) {
        memoryCacheBytes -= oldest.body.length;
      }
    }
    memoryCache.set(entry.pathname, entry);
    memoryCacheBytes += entry.body.length;
  }

  function getMemoryCache(pathname: string): CachedResource | undefined {
    const entry = memoryCache.get(pathname);
    if (!entry) {
      return undefined;
    }
    memoryCache.delete(pathname);
    memoryCache.set(pathname, entry);
    return entry;
  }

  async function readDiskCache(
    pathname: string,
  ): Promise<CachedResource | undefined> {
    if (!diskCacheDir) {
      return undefined;
    }
    const key = computeResourceKey(pathname);
    const metaPath = path.join(diskCacheDir, `${key}.json`);
    const bodyPath = path.join(diskCacheDir, `${key}.body`);
    try {
      const [rawMeta, body] = await Promise.all([
        fs.readFile(metaPath, "utf8"),
        fs.readFile(bodyPath),
      ]);
      const meta = JSON.parse(rawMeta) as Partial<DiskCacheMetadata>;
      if (
        meta.pathname !== pathname ||
        typeof meta.etag !== "string" ||
        typeof meta.fetchedAt !== "number" ||
        !Number.isFinite(meta.fetchedAt) ||
        typeof meta.expiresAt !== "number" ||
        !Number.isFinite(meta.expiresAt) ||
        meta.size !== body.length ||
        body.length > MAX_RESOURCE_BYTES ||
        computeResourceEtag(body) !== meta.etag
      ) {
        return undefined;
      }
      return {
        pathname,
        body,
        etag: meta.etag,
        fetchedAt: meta.fetchedAt,
        expiresAt: meta.expiresAt,
      };
    } catch {
      return undefined;
    }
  }

  async function writeDiskCache(entry: CachedResource): Promise<void> {
    if (!diskCacheDir) {
      return;
    }
    const key = computeResourceKey(entry.pathname);
    const metaPath = path.join(diskCacheDir, `${key}.json`);
    const bodyPath = path.join(diskCacheDir, `${key}.body`);
    const suffix = `${process.pid}.${randomUUID()}.tmp`;
    const tmpMetaPath = `${metaPath}.${suffix}`;
    const tmpBodyPath = `${bodyPath}.${suffix}`;
    const meta: DiskCacheMetadata = {
      pathname: entry.pathname,
      etag: entry.etag,
      fetchedAt: entry.fetchedAt,
      expiresAt: entry.expiresAt,
      size: entry.body.length,
    };
    try {
      await fs.mkdir(diskCacheDir, { recursive: true });
      await fs.writeFile(tmpBodyPath, entry.body);
      await fs.rename(tmpBodyPath, bodyPath);
      await fs.writeFile(tmpMetaPath, JSON.stringify(meta), "utf8");
      await fs.rename(tmpMetaPath, metaPath);
    } catch {
      await Promise.allSettled([
        fs.rm(tmpBodyPath, { force: true }),
        fs.rm(tmpMetaPath, { force: true }),
      ]);
    }
  }

  function isUsableStale(entry: CachedResource, currentTime: number): boolean {
    return currentTime - entry.fetchedAt <= staleMaxAgeMs;
  }

  async function loadResource(
    request: FastifyRequest,
    upstreamPath: string,
    ttlMs: number,
  ): Promise<FetchResourceResult> {
    const currentTime = now();
    let staleCandidate: CachedResource | undefined;

    const memEntry = getMemoryCache(upstreamPath);
    if (memEntry) {
      if (currentTime < memEntry.expiresAt) {
        return { status: 200, entry: memEntry };
      }
      if (isUsableStale(memEntry, currentTime)) {
        staleCandidate = memEntry;
      }
    }

    const diskEntry = await readDiskCache(upstreamPath);
    if (diskEntry) {
      if (currentTime < diskEntry.expiresAt) {
        putMemoryCache(diskEntry);
        return { status: 200, entry: diskEntry };
      }
      if (
        isUsableStale(diskEntry, currentTime) &&
        (!staleCandidate || diskEntry.fetchedAt > staleCandidate.fetchedAt)
      ) {
        staleCandidate = diskEntry;
      }
    }

    const existingFetch = inFlight.get(upstreamPath);
    if (existingFetch) {
      return existingFetch;
    }

    const fetchPromise = (async (): Promise<FetchResourceResult> => {
      const target = new URL(upstreamOrigin);
      target.pathname = upstreamPath;
      let response: Response;
      try {
        response = await fetchImpl(target, {
          redirect: "error",
          signal: AbortSignal.timeout(upstreamTimeoutMs),
        });
      } catch (error) {
        request.log.warn({ err: error }, "Visualization sandbox request failed");
        if (staleCandidate) {
          putMemoryCache(staleCandidate);
          return { status: 200, entry: staleCandidate };
        }
        return { status: 502 };
      }

      if (response.status === 404) {
        await response.body?.cancel();
        return { status: 404 };
      }

      if (!response.ok || response.body == null) {
        await response.body?.cancel();
        if (staleCandidate) {
          putMemoryCache(staleCandidate);
          return { status: 200, entry: staleCandidate };
        }
        return { status: 502 };
      }

      let body: Buffer;
      try {
        body = await readResponseBodyWithLimit(response, MAX_RESOURCE_BYTES);
      } catch (error) {
        request.log.warn(
          { err: error },
          "Visualization sandbox response read failed",
        );
        if (staleCandidate) {
          putMemoryCache(staleCandidate);
          return { status: 200, entry: staleCandidate };
        }
        return { status: 502 };
      }

      const fetchedAt = now();
      const entry: CachedResource = {
        pathname: upstreamPath,
        body,
        etag: computeResourceEtag(body),
        fetchedAt,
        expiresAt: fetchedAt + ttlMs,
      };
      putMemoryCache(entry);
      await writeDiskCache(entry);
      return { status: 200, entry };
    })();

    inFlight.set(upstreamPath, fetchPromise);
    try {
      return await fetchPromise;
    } finally {
      if (inFlight.get(upstreamPath) === fetchPromise) {
        inFlight.delete(upstreamPath);
      }
    }
  }

  async function serveSandbox(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<FastifyReply> {
    if (
      request.method !== "GET" ||
      !request.url.startsWith("/") ||
      request.url.startsWith("//")
    ) {
      return reply.code(404).send();
    }
    const url = URL.parse(request.url, upstreamOrigin);
    if (!url) {
      return reply.code(404).send();
    }
    const isDocument =
      url.pathname === "/" && url.searchParams.get("app") === "skybridge";
    const isAsset = ASSET_PATH_PATTERN.test(url.pathname) && url.search === "";
    if (!isDocument && !isAsset) {
      return reply.code(404).send();
    }

    // The desktop protocol uses these same public assets without forwarding
    // browser credentials. Keep this origin limited to the sandbox document
    // and its JS/CSS assets.
    const upstreamPath = isDocument ? "/mcp-app.html" : url.pathname;
    const ttlMs = isDocument ? docTtlMs : assetTtlMs;
    const result = await loadResource(request, upstreamPath, ttlMs);
    if (result.status !== 200) {
      return reply.code(result.status).send();
    }

    const { entry } = result;
    const contentType = isDocument
      ? "text/html; charset=utf-8"
      : url.pathname.endsWith(".js")
        ? "text/javascript; charset=utf-8"
        : "text/css; charset=utf-8";

    reply
      .header("X-Content-Type-Options", "nosniff")
      .header("Referrer-Policy", "no-referrer")
      .header("ETag", entry.etag);

    if (isDocument) {
      reply
        .type(contentType)
        .header("Cache-Control", "no-store")
        .header("Content-Security-Policy", documentCsp)
        .header(
          "Permissions-Policy",
          "camera=(), microphone=(), storage-access=()",
        );
      return reply.send(entry.body);
    }

    reply.header("Cache-Control", "public, max-age=3600");
    if (matchesIfNoneMatch(request.headers["if-none-match"], entry.etag)) {
      return reply.code(304).send();
    }

    return reply.type(contentType).send(entry.body);
  }

  app.addHook("onRequest", async (request, reply) => {
    if (config.isSandboxHost(request.raw.headers.host)) {
      return serveSandbox(request, reply);
    }
    if (
      request.headers.origin &&
      !config.isAllowedAppOrigin(request.headers.origin)
    ) {
      return reply.code(403).send();
    }
    return undefined;
  });

  return config;
}
