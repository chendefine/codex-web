#!/usr/bin/env node

declare global {
  var __CODEX_SHIM_VALUES__: {
    version: string;
  };
}

import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { parseArgs as parseCliArgs, promisify } from "node:util";
import zlib from "node:zlib";
import { WebSocket, WebSocketServer } from "ws";
import Fastify from "fastify";
import fastifyMultipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import { registerVisualizationSandbox } from "./visualization-sandbox";
import { installModuleAliasHook } from "./module";
import { installElectronProcessVersions } from "./electron/process-versions";
import { serialize, deserialize } from "@ungap/structured-clone";
import {
  MessagePortBridge,
  type MessagePortMain,
} from "./electron/message-port";

const brotliCompressAsync = promisify(zlib.brotliCompress);
const gzipAsync = promisify(zlib.gzip);

const SESSION_GRACE_MS = Number(
  process.env["CODEX_WEB_SESSION_GRACE_MS"] ?? 30 * 60 * 1000,
);
const MAX_DETACHED_SESSIONS = 16;
const MAX_OUTBOX_FRAMES = 4_000;
const MAX_OUTBOX_BYTES = 24 * 1024 * 1024;
const WS_HEARTBEAT_INTERVAL_MS = 25_000;
const ACK_FLUSH_DELAY_MS = 200;
const ACK_FLUSH_FRAME_INTERVAL = 32;

const MAX_COMPRESSED_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_COMPRESSIBLE_FILE_BYTES = 24 * 1024 * 1024;
const MIN_COMPRESS_BYTES = 1024;
const IMMUTABLE_ASSET_PATTERN =
  /^\/assets\/(?:async\/|locales\/|[0-9a-f]{10,}\.|[^/]+\.[0-9a-f]{8,}\.)/;
const COMPRESSIBLE_CONTENT_TYPE =
  /^(?:text\/|application\/(?:javascript|json|wasm|xml|xhtml\+xml|manifest\+json)|image\/svg\+xml)/i;

type ServerOptions = {
  host: string;
  port: number;
};

type RendererToMainMessage =
  | {
      type: "ipc-renderer-invoke";
      requestId: string;
      channel: string;
      args: unknown[];
      sourceUrl?: string;
    }
  | {
      type: "ipc-renderer-send";
      channel: string;
      args: unknown[];
      sourceUrl?: string;
    }
  | {
      type: "ipc-renderer-post-message";
      channel: string;
      message: unknown;
      portIds: string[];
      sourceUrl?: string;
    }
  | {
      type: "message-port-message";
      portId: string;
      data: unknown;
      rawJson?: true;
      portIds: string[];
    }
  | {
      type: "message-port-close";
      portId: string;
    }
  | {
      type: "workspace-directory-entries-request";
      requestId: string;
      directoryPath: string | null;
      directoriesOnly: boolean;
    };

type MainToRendererMessage =
  | {
      type: "ipc-main-post-message";
      channel: string;
      message: unknown;
      rawJson?: true;
      portIds: string[];
    }
  | {
      type: "ipc-main-event";
      channel: string;
      args: unknown[];
    }
  | {
      type: "ipc-renderer-invoke-result";
      requestId: string;
      ok: true;
      result: unknown;
    }
  | {
      type: "ipc-renderer-invoke-result";
      requestId: string;
      ok: false;
      errorMessage: string;
    }
  | {
      type: "workspace-directory-entries-result";
      requestId: string;
      ok: true;
      result: WorkspaceDirectoryEntries;
    }
  | {
      type: "workspace-directory-entries-result";
      requestId: string;
      ok: false;
      errorMessage: string;
    }
  | {
      type: "message-port-message";
      portId: string;
      data: unknown;
      rawJson?: true;
      portIds: string[];
    }
  | {
      type: "message-port-close";
      portId: string;
    };

type WireClientPacket =
  | {
      type: "ipc-frame";
      seq: number;
      ack: number;
      batch: RendererToMainMessage[];
    }
  | {
      type: "ipc-ack";
      ack: number;
    }
  | {
      type: "ipc-ping";
      id: number;
    }
  | RendererToMainMessage;

type WireServerPacket =
  | {
      type: "session-ready";
      sessionId: string;
      resumed: boolean;
      lastAck: number;
    }
  | {
      type: "session-expired";
      reason: string;
    }
  | {
      type: "ipc-frame";
      seq: number;
      ack: number;
      batch: MainToRendererMessage[];
    }
  | {
      type: "ipc-ack";
      ack: number;
    }
  | {
      type: "ipc-pong";
      id: number;
    };

function isPlainJsonValue(value: unknown, seen?: Set<object>): boolean {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return true;
  }
  if (typeof value === "number") {
    return Number.isFinite(value);
  }
  if (typeof value !== "object") {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) {
    return false;
  }
  const visited = seen ?? new Set<object>();
  if (visited.has(value)) {
    return false;
  }
  visited.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (!(i in value) || !isPlainJsonValue(value[i], visited)) {
        visited.delete(value);
        return false;
      }
    }
    visited.delete(value);
    return true;
  }
  for (const key of Object.keys(value)) {
    const prop = (value as Record<string, unknown>)[key];
    if (prop === undefined || !isPlainJsonValue(prop, visited)) {
      visited.delete(value);
      return false;
    }
  }
  visited.delete(value);
  return true;
}

function encodeTransferValue(value: unknown): {
  data: unknown;
  rawJson?: true;
} {
  if (isPlainJsonValue(value)) {
    return { data: value, rawJson: true };
  }
  return { data: serialize(value) };
}

function decodeTransferValue(data: unknown, rawJson?: boolean): unknown {
  if (rawJson) {
    return data;
  }
  return deserialize(data as ReturnType<typeof serialize>);
}

function negotiateEncoding(
  acceptEncodingHeader: string | string[] | undefined,
): "br" | "gzip" | null {
  if (!acceptEncodingHeader) {
    return null;
  }
  const header = Array.isArray(acceptEncodingHeader)
    ? acceptEncodingHeader.join(",")
    : acceptEncodingHeader;
  let brQ = 0;
  let gzipQ = 0;
  for (const part of header.split(",")) {
    const [rawName, ...params] = part.trim().toLowerCase().split(";");
    const name = rawName?.trim();
    if (!name) continue;
    let q = 1;
    for (const param of params) {
      const [k, v] = param.trim().split("=");
      if (k === "q" && v !== undefined) {
        const parsed = Number(v);
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    if (name === "br" && q > brQ) brQ = q;
    else if (name === "gzip" && q > gzipQ) gzipQ = q;
  }
  if (brQ > 0 && brQ >= gzipQ) return "br";
  if (gzipQ > 0) return "gzip";
  if (brQ > 0) return "br";
  return null;
}

async function readableToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

type WorkspaceDirectoryEntry = {
  name: string;
  path: string;
  type: "directory" | "file";
};

type WorkspaceDirectoryEntries = {
  directoryPath: string;
  parentPath: string | null;
  entries: WorkspaceDirectoryEntry[];
};

type MessagePortListener = (...args: unknown[]) => void;

type BridgedMessagePort = MessagePortMain;

function workspaceDirectoryEntryTypeRank(
  entry: WorkspaceDirectoryEntry,
): number {
  return entry.type === "directory" ? 0 : 1;
}

function workspaceDirectoryEntryHiddenRank(
  entry: WorkspaceDirectoryEntry,
): number {
  return entry.name.startsWith(".") ? 1 : 0;
}

function compareWorkspaceDirectoryEntries(
  left: WorkspaceDirectoryEntry,
  right: WorkspaceDirectoryEntry,
): number {
  return (
    workspaceDirectoryEntryTypeRank(left) -
      workspaceDirectoryEntryTypeRank(right) ||
    workspaceDirectoryEntryHiddenRank(left) -
      workspaceDirectoryEntryHiddenRank(right) ||
    left.name.localeCompare(right.name)
  );
}

type RendererWindow = {
  id: number;
  webContents: { id: number };
  destroy: () => void;
  isDestroyed: () => boolean;
  once: (event: string, listener: MessagePortListener) => unknown;
};

type IpcMainBridgeState = {
  postToRenderer?: (
    webContentsId: number,
    channel: string,
    message: unknown,
    ports: MessagePortMain[],
  ) => void;
  setRendererWindowFactory?: (factory: () => Promise<RendererWindow>) => void;
  sendToRenderer?: (
    webContentsId: number,
    message: MainToRendererMessage,
  ) => void;
  handleRendererInvoke?: (
    channel: string,
    args: unknown[],
    windowId: number,
  ) => Promise<unknown>;
  handleRendererPostMessage?: (
    channel: string,
    message: unknown,
    ports: BridgedMessagePort[],
    windowId: number,
  ) => void;
  handleRendererSend?: (
    channel: string,
    args: unknown[],
    windowId: number,
  ) => void;
};

function printUsage(): void {
  console.log(
    [
      "Usage:",
      "  server [--host <host>] [--port <port>]",
      "",
      "Defaults:",
      "  --host 127.0.0.1",
      "  --port 8214",
      "",
      "Examples:",
      "  yarn server",
      "  yarn server --port 9000",
    ].join("\n"),
  );
}

function parsePort(raw: string): number {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
    throw new Error(`Invalid port: ${raw}`);
  }
  return parsed;
}

function parseServerArgs(args: string[]): ServerOptions {
  const parsed = parseCliArgs({
    args,
    allowPositionals: false,
    options: {
      help: {
        short: "h",
        type: "boolean",
      },
      host: {
        type: "string",
      },
      port: {
        type: "string",
      },
    },
    strict: true,
  });

  if (parsed.values.help) {
    printUsage();
    process.exit(0);
  }

  return {
    host: parsed.values.host ?? "127.0.0.1",
    port: parsed.values.port ? parsePort(parsed.values.port) : 8214,
  };
}

function getIpcMainBridgeState(): IpcMainBridgeState {
  const globals = globalThis as typeof globalThis & {
    __codexElectronIpcBridge?: IpcMainBridgeState;
  };
  if (!globals.__codexElectronIpcBridge) {
    globals.__codexElectronIpcBridge = {};
  }
  return globals.__codexElectronIpcBridge;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.stack ?? error.message;
  }
  return String(error);
}

function expandHomePath(inputPath: string): string {
  if (inputPath === "~") {
    return os.homedir();
  }
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

function sanitizeDownloadFileName(
  rawName: unknown,
  fallbackPath: string,
): string {
  const candidate =
    typeof rawName === "string" && rawName.trim().length > 0
      ? rawName.trim()
      : path.basename(fallbackPath);
  const base = path.posix.basename(candidate.replaceAll("\\", "/"));
  const cleaned = base.replace(/[\x00-\x1f\x7f]/g, "_").trim();
  return cleaned.length > 0 && cleaned !== "." && cleaned !== ".."
    ? cleaned
    : "download";
}

function buildContentDisposition(fileName: string): string {
  const asciiFallback =
    fileName
      .replace(/[^\x20-\x7e]/g, "_")
      .replace(/["\\;]/g, "_")
      .trim() || "download";
  const encoded = encodeURIComponent(fileName).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

async function getWorkspaceDirectoryEntries({
  directoryPath,
  directoriesOnly,
}: {
  directoryPath: string | null;
  directoriesOnly: boolean;
}): Promise<WorkspaceDirectoryEntries> {
  const requestedPath = expandHomePath(directoryPath?.trim() || os.homedir());
  const resolvedPath = path.resolve(requestedPath);
  const stat = await fs.stat(resolvedPath);
  if (!stat.isDirectory()) {
    throw new Error(`Directory not found: ${requestedPath}`);
  }

  const entries = (await fs.readdir(resolvedPath, { withFileTypes: true }))
    .flatMap((entry): WorkspaceDirectoryEntry[] => {
      const type = entry.isDirectory() ? "directory" : "file";
      if (directoriesOnly && type !== "directory") {
        return [];
      }

      return [
        {
          name: entry.name,
          path: path.join(resolvedPath, entry.name),
          type,
        },
      ];
    })
    .sort(compareWorkspaceDirectoryEntries);

  const rootPath = path.parse(resolvedPath).root;
  const parentPath =
    resolvedPath === rootPath ? null : path.dirname(resolvedPath);

  return {
    directoryPath: resolvedPath,
    parentPath,
    entries,
  };
}

function ensureElectronLikeProcessContext(): void {
  process.env.BUILD_FLAVOR = "prod";
  installElectronProcessVersions();

  const processWithElectronFields = process as NodeJS.Process & {
    getSystemVersion?: () => string;
    resourcesPath?: string;
    type?: string;
  };
  const systemVersion =
    process.platform === "darwin"
      ? execFileSync("/usr/bin/sw_vers", ["-productVersion"], {
          encoding: "utf8",
        }).trim()
      : os.release();
  processWithElectronFields.getSystemVersion ??= () => systemVersion;
  processWithElectronFields.resourcesPath ??= path.resolve(
    __dirname,
    "../../scratch/asar",
  );
  processWithElectronFields.type ??= "browser";
}

async function startIpcBridgeServer(options: ServerOptions): Promise<void> {
  const bridgeState = getIpcMainBridgeState();
  const app = Fastify({ logger: false });
  const visualizationSandbox = registerVisualizationSandbox(app);
  const websocketServer = new WebSocketServer({
    noServer: true,
    perMessageDeflate: {
      zlibDeflateOptions: {
        chunkSize: 1024,
        memLevel: 7,
        level: 3,
      },
      zlibInflateOptions: {
        chunkSize: 10 * 1024,
      },
      clientNoContextTakeover: true,
      serverNoContextTakeover: true,
      serverMaxWindowBits: 10,
      concurrencyLimit: 10,
      threshold: 1024,
    },
  });

  const compressedCache = new Map<string, Buffer>();
  let compressedCacheBytes = 0;
  const inFlightCompression = new Map<string, Promise<Buffer>>();

  function putCompressedCache(key: string, value: Buffer): void {
    if (value.length > MAX_COMPRESSED_CACHE_BYTES / 2) {
      return;
    }
    const existing = compressedCache.get(key);
    if (existing) {
      compressedCacheBytes -= existing.length;
      compressedCache.delete(key);
    }
    while (
      compressedCache.size > 0 &&
      compressedCacheBytes + value.length > MAX_COMPRESSED_CACHE_BYTES
    ) {
      const oldestKey = compressedCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldestVal = compressedCache.get(oldestKey);
      compressedCache.delete(oldestKey);
      if (oldestVal) compressedCacheBytes -= oldestVal.length;
    }
    compressedCache.set(key, value);
    compressedCacheBytes += value.length;
  }

  function appendVaryAcceptEncoding(reply: {
    getHeader: (name: string) => unknown;
    header: (name: string, value: unknown) => unknown;
  }): void {
    const existing = reply.getHeader("vary");
    if (!existing) {
      reply.header("vary", "Accept-Encoding");
      return;
    }
    const current = Array.isArray(existing)
      ? existing.join(", ")
      : String(existing);
    if (!current.toLowerCase().includes("accept-encoding")) {
      reply.header("vary", `${current}, Accept-Encoding`);
    }
  }

  app.addHook("onSend", async (request, reply, payload) => {
    if (
      request.method !== "GET" ||
      reply.statusCode !== 200 ||
      request.headers["range"] ||
      reply.getHeader("content-encoding") ||
      payload == null
    ) {
      return payload;
    }

    const contentType = reply.getHeader("content-type");
    if (
      typeof contentType !== "string" ||
      !COMPRESSIBLE_CONTENT_TYPE.test(contentType)
    ) {
      return payload;
    }

    appendVaryAcceptEncoding(reply);

    const encoding = negotiateEncoding(request.headers["accept-encoding"]);
    if (!encoding) {
      return payload;
    }

    const rawLengthHeader = reply.getHeader("content-length");
    const knownLength =
      typeof rawLengthHeader === "number"
        ? rawLengthHeader
        : typeof rawLengthHeader === "string"
          ? Number(rawLengthHeader)
          : NaN;
    if (
      Number.isFinite(knownLength) &&
      (knownLength < MIN_COMPRESS_BYTES ||
        knownLength > MAX_COMPRESSIBLE_FILE_BYTES)
    ) {
      return payload;
    }

    const etag = reply.getHeader("etag");
    if (typeof etag === "string" && !etag.startsWith("W/")) {
      reply.header("etag", `W/${etag}`);
    }
    const cacheKey =
      typeof etag === "string" ? `${request.url}|${etag}|${encoding}` : null;

    if (cacheKey) {
      const cached = compressedCache.get(cacheKey);
      if (cached) {
        compressedCache.delete(cacheKey);
        compressedCache.set(cacheKey, cached);
        if (payload instanceof Readable) {
          payload.destroy();
        }
        reply.header("content-encoding", encoding);
        reply.header("content-length", cached.length);
        return cached;
      }

      const pending = inFlightCompression.get(cacheKey);
      if (pending) {
        if (payload instanceof Readable) {
          payload.destroy();
        }
        const compressed = await pending;
        reply.header("content-encoding", encoding);
        reply.header("content-length", compressed.length);
        return compressed;
      }
    }

    let rawBuffer: Buffer;
    if (Buffer.isBuffer(payload)) {
      rawBuffer = payload;
    } else if (typeof payload === "string") {
      rawBuffer = Buffer.from(payload);
    } else if (payload instanceof Readable) {
      rawBuffer = await readableToBuffer(payload);
    } else {
      return payload;
    }

    if (
      rawBuffer.length < MIN_COMPRESS_BYTES ||
      rawBuffer.length > MAX_COMPRESSIBLE_FILE_BYTES
    ) {
      reply.header("content-length", rawBuffer.length);
      return rawBuffer;
    }

    const compressPromise =
      encoding === "br"
        ? brotliCompressAsync(rawBuffer, {
            params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 },
          })
        : gzipAsync(rawBuffer, { level: 6 });

    if (cacheKey) {
      inFlightCompression.set(cacheKey, compressPromise);
    }
    let compressed: Buffer;
    try {
      compressed = await compressPromise;
    } finally {
      if (cacheKey) {
        inFlightCompression.delete(cacheKey);
      }
    }

    if (cacheKey) {
      putCompressedCache(cacheKey, compressed);
    }

    reply.header("content-encoding", encoding);
    reply.header("content-length", compressed.length);
    return compressed;
  });

  await app.register(fastifyMultipart, {
    limits: {
      fileSize: Infinity,
    },
  });

  const uploadRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), "codex-web-uploads-"),
  );

  app.post("/__backend/upload", async (request, reply) => {
    if (!request.isMultipart()) {
      return reply.code(400).send({ error: "expected multipart upload body" });
    }

    const files = await Array.fromAsync(
      (async function* () {
        for await (const part of request.files()) {
          const label = part.filename?.trim() || "upload";

          const uploadedPath = path.join(uploadRoot, randomUUID());

          await fs.writeFile(uploadedPath, await part.toBuffer());

          yield {
            label,
            path: uploadedPath,
            fsPath: uploadedPath,
          };
        }
      })(),
    );

    return reply.send({ files });
  });

  app.get("/__backend/download", async (request, reply) => {
    const query = request.query as { fileName?: unknown; path?: unknown };
    const rawPath = typeof query.path === "string" ? query.path.trim() : "";
    if (!rawPath) {
      return reply
        .code(400)
        .send({ error: "Missing required query parameter: path" });
    }

    const resolvedPath = path.resolve(expandHomePath(rawPath));
    let stat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      stat = await fs.stat(resolvedPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return reply.code(404).send({ error: `File not found: ${resolvedPath}` });
      }
      if (code === "EACCES" || code === "EPERM") {
        return reply
          .code(403)
          .send({ error: `Permission denied: ${resolvedPath}` });
      }
      throw error;
    }

    if (!stat.isFile()) {
      return reply.code(400).send({ error: "Path is not a regular file" });
    }

    const downloadName = sanitizeDownloadFileName(query.fileName, resolvedPath);
    reply.header("Content-Type", "application/octet-stream");
    reply.header("Content-Disposition", buildContentDisposition(downloadName));
    reply.header("Content-Length", stat.size);
    reply.header("Cache-Control", "no-store");
    reply.header("X-Content-Type-Options", "nosniff");

    if (request.method === "HEAD") {
      return reply.send(Readable.from([]));
    }

    return reply.send(createReadStream(resolvedPath));
  });

  await app.register(fastifyStatic, {
    root: "/",
    prefix: "/@fs/",
    decorateReply: false,
  });

  const webviewRoot = path.resolve(__dirname, "../../scratch/asar/webview");
  const injectedIndexHtml = visualizationSandbox
    ? await (async () => {
        const rawHtml = await fs.readFile(
          path.join(webviewRoot, "index.html"),
          "utf8",
        );
        const body = Buffer.from(
          visualizationSandbox.injectIntoIndexHtml(rawHtml),
          "utf8",
        );
        const etag = `"index-${createHash("sha256").update(body).digest("hex").slice(0, 24)}"`;
        return { body, etag };
      })()
    : null;

  await app.register(fastifyStatic, {
    root: webviewRoot,
    prefix: "/",
    cacheControl: false,
    index: false,
    setHeaders(res, filePath) {
      const relPath =
        "/" + path.relative(webviewRoot, filePath).split(path.sep).join("/");
      if (IMMUTABLE_ASSET_PATTERN.test(relPath)) {
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      } else {
        res.setHeader("Cache-Control", "no-cache");
      }
    },
  });

  function sendIndexHtml(
    request: { headers: Record<string, string | string[] | undefined> },
    reply: {
      sendFile: (filename: string) => unknown;
      header: (name: string, value: string) => unknown;
      code: (statusCode: number) => { send: () => unknown };
      type: (contentType: string) => { send: (payload: Buffer) => unknown };
    },
  ): unknown {
    if (!injectedIndexHtml) {
      return reply.sendFile("index.html");
    }
    reply.header("Cache-Control", "no-cache");
    reply.header("ETag", injectedIndexHtml.etag);
    const ifNoneMatch = request.headers["if-none-match"];
    if (ifNoneMatch) {
      const raw = Array.isArray(ifNoneMatch)
        ? ifNoneMatch.join(",")
        : ifNoneMatch;
      const target = injectedIndexHtml.etag.replace(/^W\//, "");
      if (
        raw
          .split(",")
          .some((tag) => {
            const candidate = tag.trim();
            return (
              candidate === "*" ||
              candidate === injectedIndexHtml.etag ||
              candidate.replace(/^W\//, "") === target
            );
          })
      ) {
        return reply.code(304).send();
      }
    }
    return reply
      .type("text/html; charset=utf-8")
      .send(injectedIndexHtml.body);
  }

  app.get("/", async (request, reply) => {
    return sendIndexHtml(request, reply);
  });

  app.get("/index.html", async (request, reply) => {
    return sendIndexHtml(request, reply);
  });

  app.setNotFoundHandler((request, reply) => {
    if (
      request.url.startsWith("/@fs/") ||
      request.url.startsWith("/__backend/")
    ) {
      return reply.code(404).send({ error: "Not Found" });
    }

    if (request.method === "GET") {
      return sendIndexHtml(request, reply);
    }
    return reply.code(404).send({ error: "Not Found" });
  });

  app.server.on("upgrade", (request, socket, head) => {
    const requestUrl = request.url ?? "/";
    const host = request.headers.host ?? "localhost";
    const url = URL.parse(requestUrl, `http://${host}`);
    if (
      !url ||
      url.pathname !== "/__backend/ipc" ||
      (visualizationSandbox &&
        (visualizationSandbox.isSandboxHost(request.headers.host) ||
          (request.headers.origin &&
            !visualizationSandbox.isAllowedAppOrigin(request.headers.origin))))
    ) {
      socket.destroy();
      return;
    }

    websocketServer.handleUpgrade(request, socket, head, (upgradedSocket) => {
      websocketServer.emit("connection", upgradedSocket, request);
    });
  });

  type BufferedFrame = {
    seq: number;
    payload: string;
    bytes: number;
  };

  const sessions = new Map<string, BridgeSession>();
  const rendererSessions = new Map<number, BridgeSession>();
  const rendererWindowFactory = new Promise<() => Promise<RendererWindow>>(
    (resolve) => {
      bridgeState.setRendererWindowFactory = resolve;
    },
  );

  function dispatchPostMessage(
    channel: string,
    message: unknown,
    ports: MessagePortMain[],
    windowId: number,
  ): void {
    const handler = bridgeState.handleRendererPostMessage;
    if (handler) {
      handler(channel, message, ports, windowId);
      return;
    }

    console.error(
      `[ipc-bridge] no ipcMain postMessage handler for channel ${channel}`,
    );
    for (const port of ports) {
      port.close();
    }
  }

  function evictOldestDetachedSessions(): void {
    const detached = [...sessions.values()]
      .filter((session) => !session.destroyed && session.detachedAt !== null)
      .sort((a, b) => (a.detachedAt ?? 0) - (b.detachedAt ?? 0));
    while (detached.length > MAX_DETACHED_SESSIONS) {
      const oldest = detached.shift();
      oldest?.destroy("Too many detached sessions");
    }
  }

  class BridgeSession {
    readonly sessionId: string;
    readonly portBridge: MessagePortBridge;
    readonly rendererReady: Promise<RendererWindow | undefined>;
    rendererWindow: RendererWindow | undefined;
    socket: WebSocket | null = null;
    isAlive = true;
    destroyed = false;
    detachedAt: number | null = null;
    private evictTimer: ReturnType<typeof setTimeout> | null = null;
    private ackTimer: ReturnType<typeof setTimeout> | null = null;
    private nextServerSeq = 0;
    private lastClientSeq = 0;
    private lastAckedServerSeq = 0;
    private unackedClientFrames = 0;
    private pendingBatch: MainToRendererMessage[] = [];
    private batchScheduled = false;
    private outbox: BufferedFrame[] = [];
    private outboxBytes = 0;
    private outboxOverflowed = false;
    private outboxFloorSeq = 0;
    private inboundChain: Promise<void> = Promise.resolve();

    constructor(sessionId: string) {
      this.sessionId = sessionId;
      this.portBridge = new MessagePortBridge((packet) => {
        if (packet.type === "message-port-message") {
          const encoded = encodeTransferValue(packet.data);
          this.enqueue({
            type: "message-port-message",
            portId: packet.portId,
            portIds: packet.portIds,
            data: encoded.data,
            ...(encoded.rawJson ? { rawJson: true } : {}),
          });
        } else {
          this.enqueue(packet);
        }
      });

      // Each tab is a real registered app view, with its own IPC client and ownership.
      this.rendererReady = rendererWindowFactory
        .then(async (createWindow) => {
          if (this.destroyed) return undefined;
          const window = await createWindow();
          if (this.destroyed || window.isDestroyed()) {
            if (!window.isDestroyed()) {
              window.destroy();
            }
            return undefined;
          }
          this.rendererWindow = window;
          rendererSessions.set(window.webContents.id, this);
          // Workspace changes can close an app view while its browser is connected.
          window.once("closed", () => {
            if (!this.destroyed) {
              this.destroy("Renderer window closed");
            }
          });
          return window;
        })
        .catch((error) => {
          console.error("[ipc-bridge] failed to create renderer window", error);
          this.destroy("Renderer initialization failed");
          return undefined;
        });
    }

    enqueue(message: MainToRendererMessage): void {
      if (this.destroyed) return;
      this.pendingBatch.push(message);
      if (!this.batchScheduled) {
        this.batchScheduled = true;
        queueMicrotask(() => this.flushBatch());
      }
    }

    private flushBatch(): void {
      this.batchScheduled = false;
      if (this.destroyed || this.pendingBatch.length === 0) return;

      const batch = this.pendingBatch.splice(0);
      const seq = ++this.nextServerSeq;
      const envelope: WireServerPacket = {
        type: "ipc-frame",
        seq,
        ack: this.lastClientSeq,
        batch,
      };
      this.clearAckTimer();
      this.unackedClientFrames = 0;

      const payload = JSON.stringify(envelope);
      const bytes = Buffer.byteLength(payload);

      if (!this.outboxOverflowed) {
        this.outbox.push({ seq, payload, bytes });
        this.outboxBytes += bytes;
        if (
          this.outbox.length > MAX_OUTBOX_FRAMES ||
          this.outboxBytes > MAX_OUTBOX_BYTES
        ) {
          if (this.socket?.readyState === WebSocket.OPEN) {
            while (
              this.outbox.length > MAX_OUTBOX_FRAMES ||
              this.outboxBytes > MAX_OUTBOX_BYTES
            ) {
              const dropped = this.outbox.shift();
              if (!dropped) break;
              this.outboxBytes -= dropped.bytes;
              this.outboxFloorSeq = dropped.seq;
            }
          } else {
            this.outboxOverflowed = true;
            this.outbox.length = 0;
            this.outboxBytes = 0;
          }
        }
      }

      if (this.socket?.readyState === WebSocket.OPEN) {
        this.socket.send(payload);
      }
    }

    private clearAckTimer(): void {
      if (this.ackTimer !== null) {
        clearTimeout(this.ackTimer);
        this.ackTimer = null;
      }
    }

    private scheduleAck(): void {
      this.unackedClientFrames += 1;
      if (this.unackedClientFrames >= ACK_FLUSH_FRAME_INTERVAL) {
        this.sendAckNow();
        return;
      }
      if (this.ackTimer === null) {
        this.ackTimer = setTimeout(() => {
          this.ackTimer = null;
          this.sendAckNow();
        }, ACK_FLUSH_DELAY_MS);
      }
    }

    private sendAckNow(): void {
      this.clearAckTimer();
      this.unackedClientFrames = 0;
      if (this.socket?.readyState === WebSocket.OPEN) {
        const packet: WireServerPacket = {
          type: "ipc-ack",
          ack: this.lastClientSeq,
        };
        this.socket.send(JSON.stringify(packet));
      }
    }

    ackFromClient(ack: number): void {
      if (!Number.isFinite(ack) || ack <= this.lastAckedServerSeq) return;
      this.lastAckedServerSeq = ack;
      while (this.outbox.length > 0 && this.outbox[0]!.seq <= ack) {
        const removed = this.outbox.shift()!;
        this.outboxBytes -= removed.bytes;
      }
    }

    canResumeFrom(lastAck: number): boolean {
      if (this.destroyed || this.outboxOverflowed) return false;
      if (!Number.isInteger(lastAck) || lastAck < 0) return false;
      if (lastAck < this.outboxFloorSeq) return false;
      if (lastAck > this.nextServerSeq) return false;
      return true;
    }

    attachSocket(
      socket: WebSocket,
      resumed: boolean,
      clientLastAck: number,
    ): void {
      if (this.evictTimer !== null) {
        clearTimeout(this.evictTimer);
        this.evictTimer = null;
      }
      this.detachedAt = null;

      if (this.socket && this.socket !== socket) {
        const previous = this.socket;
        this.socket = null;
        try {
          previous.terminate();
        } catch {
          // ignore
        }
      }

      this.socket = socket;
      this.isAlive = true;
      this.ackFromClient(clientLastAck);

      socket.on("pong", () => {
        if (this.socket === socket) {
          this.isAlive = true;
        }
      });

      const readyPacket: WireServerPacket = {
        type: "session-ready",
        sessionId: this.sessionId,
        resumed,
        lastAck: this.lastClientSeq,
      };
      socket.send(JSON.stringify(readyPacket));

      for (const frame of this.outbox) {
        if (frame.seq > clientLastAck && socket.readyState === WebSocket.OPEN) {
          socket.send(frame.payload);
        }
      }

      if (this.pendingBatch.length > 0) {
        this.flushBatch();
      }

      socket.on("close", () => {
        this.detachSocket(socket);
      });

      socket.on("message", (rawData) => {
        if (this.socket !== socket || this.destroyed) return;
        this.isAlive = true;
        let packet: WireClientPacket;
        try {
          packet = JSON.parse(String(rawData)) as WireClientPacket;
        } catch (error) {
          console.error("[ipc-bridge] invalid JSON payload", error);
          return;
        }
        this.handleClientPacket(socket, packet);
      });
    }

    private detachSocket(socket: WebSocket): void {
      if (this.socket !== socket) return;
      this.socket = null;
      this.clearAckTimer();
      if (this.destroyed) return;

      this.detachedAt = Date.now();
      this.evictTimer = setTimeout(() => {
        this.evictTimer = null;
        this.destroy("Session idle timeout");
      }, SESSION_GRACE_MS);
      this.evictTimer.unref?.();
      evictOldestDetachedSessions();
    }

    private handleClientPacket(
      socket: WebSocket,
      packet: WireClientPacket,
    ): void {
      if (packet.type === "ipc-ping") {
        if (socket.readyState === WebSocket.OPEN) {
          const pong: WireServerPacket = { type: "ipc-pong", id: packet.id };
          socket.send(JSON.stringify(pong));
        }
        return;
      }

      if (packet.type === "ipc-ack") {
        this.ackFromClient(packet.ack);
        return;
      }

      if (packet.type === "ipc-frame") {
        this.ackFromClient(packet.ack);
        if (packet.seq <= this.lastClientSeq) {
          this.scheduleAck();
          return;
        }
        this.lastClientSeq = packet.seq;
        this.scheduleAck();
        const messages = packet.batch;
        this.inboundChain = this.inboundChain.then(async () => {
          const window = await this.rendererReady;
          if (!window || this.destroyed) return;
          for (const message of messages) {
            if (this.destroyed) return;
            this.handleRendererMessage(window, message);
          }
        });
        return;
      }

      // Backwards-compatible fallback for unframed client messages
      const singleMessage = packet;
      this.inboundChain = this.inboundChain.then(async () => {
        const window = await this.rendererReady;
        if (!window || this.destroyed) return;
        this.handleRendererMessage(window, singleMessage);
      });
    }

    private handleRendererMessage(
      window: RendererWindow,
      message: RendererToMainMessage,
    ): void {
      if (message.type === "ipc-renderer-send") {
        bridgeState.handleRendererSend?.(
          message.channel,
          message.args,
          window.id,
        );
        return;
      }

      if (
        message.type === "ipc-renderer-post-message" ||
        message.type === "message-port-message" ||
        message.type === "message-port-close"
      ) {
        try {
          if (message.type === "ipc-renderer-post-message") {
            const ports = this.portBridge.importPorts(message.portIds);
            dispatchPostMessage(
              message.channel,
              message.message,
              ports,
              window.id,
            );
          } else if (message.type === "message-port-message") {
            this.portBridge.receive({
              ...message,
              data: decodeTransferValue(message.data, message.rawJson),
            });
          } else {
            this.portBridge.receive(message);
          }
        } catch (error) {
          console.error("[ipc-bridge] invalid MessagePort payload", error);
          this.destroy("Invalid MessagePort payload");
        }
        return;
      }

      if (message.type === "workspace-directory-entries-request") {
        const { requestId } = message;
        getWorkspaceDirectoryEntries(message)
          .then((result) => {
            this.enqueue({
              type: "workspace-directory-entries-result",
              requestId,
              ok: true,
              result,
            });
          })
          .catch((error) => {
            this.enqueue({
              type: "workspace-directory-entries-result",
              requestId,
              ok: false,
              errorMessage:
                error instanceof Error ? error.message : String(error),
            });
          });
        return;
      }

      if (message.type === "ipc-renderer-invoke") {
        const { channel, requestId, args } = message;
        Promise.resolve(
          bridgeState.handleRendererInvoke?.(channel, args, window.id) ??
            Promise.reject(
              new Error(
                `[ipc-bridge] no ipcMain.handle for channel ${channel}`,
              ),
            ),
        )
          .then((result) => {
            this.enqueue({
              type: "ipc-renderer-invoke-result",
              requestId,
              ok: true,
              result,
            });
          })
          .catch((error) => {
            this.enqueue({
              type: "ipc-renderer-invoke-result",
              requestId,
              ok: false,
              errorMessage: errorMessage(error),
            });
          });
      }
    }

    destroy(reason: string): void {
      if (this.destroyed) return;
      this.destroyed = true;
      sessions.delete(this.sessionId);
      if (this.evictTimer !== null) {
        clearTimeout(this.evictTimer);
        this.evictTimer = null;
      }
      this.clearAckTimer();
      this.pendingBatch.length = 0;
      this.outbox.length = 0;
      this.outboxBytes = 0;
      this.portBridge.close();

      if (this.rendererWindow) {
        const win = this.rendererWindow;
        this.rendererWindow = undefined;
        rendererSessions.delete(win.webContents.id);
        if (!win.isDestroyed()) {
          win.destroy();
        }
      }

      if (this.socket) {
        const sock = this.socket;
        this.socket = null;
        if (sock.readyState === WebSocket.OPEN) {
          const expiredPacket: WireServerPacket = {
            type: "session-expired",
            reason,
          };
          try {
            sock.send(JSON.stringify(expiredPacket));
            sock.close(4404, reason.slice(0, 120));
          } catch {
            // ignore
          }
        }
      }
    }
  }

  bridgeState.sendToRenderer = (webContentsId, message): void => {
    rendererSessions.get(webContentsId)?.enqueue(message);
  };

  bridgeState.postToRenderer = (
    webContentsId,
    channel,
    message,
    ports,
  ): void => {
    const session = rendererSessions.get(webContentsId);
    if (!session) {
      for (const port of ports) port.close();
      return;
    }
    const encoded = encodeTransferValue(message);
    session.enqueue({
      type: "ipc-main-post-message",
      channel,
      message: encoded.data,
      ...(encoded.rawJson ? { rawJson: true } : {}),
      portIds: session.portBridge.exportPorts(ports),
    });
  };

  const heartbeatInterval = setInterval(() => {
    for (const session of sessions.values()) {
      const sock = session.socket;
      if (!sock || sock.readyState !== WebSocket.OPEN) continue;
      if (!session.isAlive) {
        sock.terminate();
        continue;
      }
      session.isAlive = false;
      try {
        sock.ping();
      } catch {
        sock.terminate();
      }
    }
  }, WS_HEARTBEAT_INTERVAL_MS);
  heartbeatInterval.unref?.();

  websocketServer.on("connection", (socket, request) => {
    const requestUrl = request.url ?? "/__backend/ipc";
    const host = request.headers.host ?? "localhost";
    const url = new URL(requestUrl, `http://${host}`);
    const requestedSessionId = url.searchParams.get("sessionId")?.trim() || "";
    const isResume = url.searchParams.get("resume") === "1";
    const lastAckParam = Number(url.searchParams.get("lastAck") ?? "0");
    const lastAck =
      Number.isInteger(lastAckParam) && lastAckParam >= 0 ? lastAckParam : 0;

    if (isResume) {
      const existing = requestedSessionId
        ? sessions.get(requestedSessionId)
        : undefined;
      if (existing && existing.canResumeFrom(lastAck)) {
        existing.attachSocket(socket, true, lastAck);
        return;
      }
      const expired: WireServerPacket = {
        type: "session-expired",
        reason: existing ? "Session buffer overflowed" : "Session not found",
      };
      socket.send(JSON.stringify(expired));
      socket.close(4404, expired.reason);
      return;
    }

    const sessionId = requestedSessionId || randomUUID();
    const existing = sessions.get(sessionId);
    if (existing) {
      if (existing.canResumeFrom(lastAck)) {
        existing.attachSocket(socket, true, lastAck);
        return;
      }
      existing.destroy("Replaced by new session");
    }

    const session = new BridgeSession(sessionId);
    sessions.set(sessionId, session);
    session.attachSocket(socket, false, 0);
  });

  await app.listen({ host: options.host, port: options.port });
  console.log(`IPC bridge listening at ws://${options.host}:${options.port}`);

  ensureElectronLikeProcessContext();
  installModuleAliasHook();

  const packageJson = JSON.parse(
    await fs.readFile(
      path.resolve(__dirname, "../../scratch/asar/package.json"),
      "utf8",
    ),
  );

  globalThis.__CODEX_SHIM_VALUES__ = {
    version: packageJson.version,
  };

  // The upstream entrypoint initializes network policy and starts the app once.
  require(path.resolve(__dirname, "../../scratch/asar", packageJson.main));
}

async function main(args: string[]) {
  const options = parseServerArgs(args);

  await startIpcBridgeServer(options);
}

main(process.argv.slice(2));
