import { emitRendererEvent, isRecord } from "./shim";

type CodexFetchMessage = {
  body?: string;
  headers?: Record<string, string>;
  hostId?: string;
  method: string;
  requestId: string;
  type: "fetch";
  url: string;
};

type PickFilesRequest = {
  imagesOnly?: boolean;
  pickerTitle?: string;
};

function openBrowserFilePicker({
  allowMultiple,
  imagesOnly,
}: {
  allowMultiple: boolean;
  imagesOnly?: boolean;
}): Promise<File[]> {
  return new Promise((resolve, reject) => {
    const input = document.createElement("input");
    let settled = false;

    function cleanup(): void {
      input.removeEventListener("cancel", handleCancel);
      input.removeEventListener("change", handleChange);
      input.remove();
    }

    function finish(files: File[]): void {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(files);
    }

    function fail(error: unknown): void {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(error);
    }

    function handleCancel(): void {
      finish([]);
    }

    function handleChange(): void {
      finish(Array.from(input.files ?? []));
    }

    input.type = "file";
    input.multiple = allowMultiple;
    if (imagesOnly) {
      input.accept = "image/*";
    }
    Object.assign(input.style, {
      height: "1px",
      left: "-9999px",
      opacity: "0",
      position: "fixed",
      top: "0",
      width: "1px",
    });
    input.addEventListener("cancel", handleCancel);
    input.addEventListener("change", handleChange);
    document.body.append(input);

    try {
      input.click();
    } catch (error) {
      fail(error);
    }
  });
}

async function uploadFiles(files: File[]) {
  if (files.length === 0) {
    return [];
  }

  const uploadUrl = new URL("/__backend/upload", window.location.href);
  const formData = new FormData();

  for (const file of files) {
    formData.append("files", file, file.name || "upload");
  }

  const response = await fetch(uploadUrl, {
    method: "POST",
    body: formData,
  });

  if (!response.ok) {
    throw new Error(`Upload failed: ${response.status} ${response.statusText}`);
  }

  return (await response.json()).files;
}

export async function handleLocalFilePickerMessage(message: CodexFetchMessage) {
  try {
    const response = await handleLocalFilePickerMessageInner(message);

    sendFetchResponse(message, {
      responseType: "success",
      body: response,
    });
  } catch (error) {
    console.error(error);

    sendFetchResponse(message, {
      responseType: "error",
      status: 432,
      error: errorMessage(error),
    });
  }
}

async function handleLocalFilePickerMessageInner(message: CodexFetchMessage) {
  const request = parsePickFilesRequest(message);
  const allowMultiple = message.url === "vscode://codex/pick-files";

  const selectedFiles = await openBrowserFilePicker({
    allowMultiple,
    imagesOnly: request.imagesOnly,
  });

  const uploadedFiles = await uploadFiles(selectedFiles);

  return allowMultiple
    ? { files: uploadedFiles }
    : { file: uploadedFiles[0] ?? null };
}

function isCodexFetchMessage(value: unknown): value is CodexFetchMessage {
  return isRecord(value) && value.type === "fetch";
}

export function isLocalFilePickerMessage(
  value: unknown,
): value is CodexFetchMessage {
  return (
    isCodexFetchMessage(value) &&
    value.method.toUpperCase() === "POST" &&
    (value.url === "vscode://codex/pick-files" ||
      value.url === "vscode://codex/pick-file")
  );
}

function parsePickFilesRequest(message: CodexFetchMessage): PickFilesRequest {
  if (!message.body) {
    return {};
  }

  try {
    const parsed = JSON.parse(message.body) as unknown;
    if (!isRecord(parsed)) {
      return {};
    }
    return {
      imagesOnly:
        typeof parsed.imagesOnly === "boolean" ? parsed.imagesOnly : undefined,
      pickerTitle:
        typeof parsed.pickerTitle === "string" ? parsed.pickerTitle : undefined,
    };
  } catch {
    return {};
  }
}

function sendFetchResponse(
  message: CodexFetchMessage,
  response:
    | {
        responseType: "success";
        body: unknown;
        status?: number;
      }
    | {
        responseType: "error";
        error: string;
        status?: number;
      },
): void {
  const payload =
    response.responseType === "success"
      ? {
          type: "fetch-response",
          responseType: "success",
          requestId: message.requestId,
          status: response.status ?? 200,
          headers: { "content-type": "application/json" },
          bodyJsonString: JSON.stringify(response.body),
        }
      : {
          type: "fetch-response",
          responseType: "error",
          requestId: message.requestId,
          status: response.status ?? 432,
          error: response.error,
        };

  emitRendererEvent("codex_desktop:message-for-view", [payload]);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function getDisposeSymbol(): symbol {
  return (Symbol as { dispose?: symbol }).dispose ?? Symbol.for("dispose");
}

function withDispose<T extends object>(value: T): T {
  const disposeSymbol = getDisposeSymbol();
  if (!(disposeSymbol in value)) {
    Object.defineProperty(value, disposeSymbol, {
      configurable: true,
      enumerable: false,
      value: () => undefined,
    });
  }
  return value;
}

async function awaitDisposable<T>(value: T | PromiseLike<T>): Promise<T> {
  const disposeSymbol = getDisposeSymbol();
  try {
    return await value;
  } finally {
    if (
      value !== null &&
      (typeof value === "object" || typeof value === "function")
    ) {
      const dispose: unknown = Reflect.get(value as object, disposeSymbol);
      if (typeof dispose === "function") {
        Reflect.apply(dispose as () => void, value, []);
      }
    }
  }
}

export function sanitizeDownloadFileName(
  rawName?: unknown,
  fallbackPath?: unknown,
): string {
  const candidate =
    typeof rawName === "string" && rawName.trim().length > 0
      ? rawName.trim()
      : typeof fallbackPath === "string" && fallbackPath.trim().length > 0
        ? fallbackPath.trim()
        : "download";
  const normalized = candidate.replaceAll("\\", "/").replace(/\/+$/, "");
  const lastSlash = normalized.lastIndexOf("/");
  const base = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
  const cleaned = base.replace(/[\x00-\x1f\x7f]/g, "_").trim();
  return cleaned.length > 0 && cleaned !== "." && cleaned !== ".."
    ? cleaned
    : "download";
}

export function buildBackendDownloadUrl(
  filePath: string,
  fileName: string,
): string {
  const url = new URL("/__backend/download", window.location.href);
  url.searchParams.set("path", filePath);
  url.searchParams.set("fileName", fileName);
  return url.toString();
}

export function triggerBrowserUrlDownload(
  url: string,
  fileName: string,
): void {
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.append(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
  }
}

export function triggerBrowserBlobDownload(
  blob: Blob,
  fileName: string,
): void {
  const objectUrl = URL.createObjectURL(blob);
  try {
    triggerBrowserUrlDownload(objectUrl, fileName);
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
  }
}

function toOwnedUint8Array(data: unknown): Uint8Array<ArrayBuffer> {
  if (data instanceof Uint8Array) {
    const copy = new Uint8Array(new ArrayBuffer(data.byteLength));
    copy.set(data);
    return copy;
  }
  if (data instanceof ArrayBuffer) {
    const copy = new Uint8Array(new ArrayBuffer(data.byteLength));
    copy.set(new Uint8Array(data));
    return copy;
  }
  if (ArrayBuffer.isView(data)) {
    const view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const copy = new Uint8Array(new ArrayBuffer(view.byteLength));
    copy.set(view);
    return copy;
  }
  if (Array.isArray(data)) {
    const copy = new Uint8Array(new ArrayBuffer(data.length));
    for (let i = 0; i < data.length; i += 1) {
      copy[i] = Number(data[i]) & 0xff;
    }
    return copy;
  }
  throw new TypeError("Unsupported binary payload for file download");
}

type Uint8ArrayWithFromBase64 = Uint8ArrayConstructor & {
  fromBase64?: (base64: string) => Uint8Array<ArrayBuffer>;
};

function decodeBase64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const uint8ArrayCtor = Uint8Array as Uint8ArrayWithFromBase64;
  if (typeof uint8ArrayCtor.fromBase64 === "function") {
    return uint8ArrayCtor.fromBase64(base64);
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function invokeCallbackSafely(callback: unknown): void {
  if (typeof callback !== "function") {
    return;
  }
  try {
    const result = (callback as () => unknown)();
    if (result && typeof (result as PromiseLike<unknown>).then === "function") {
      Promise.resolve(result).catch(() => undefined);
    }
  } catch {
    // ignore callback errors
  }
}

async function downloadWorkspaceFilePath(
  proxyTarget: Record<PropertyKey, unknown>,
  request: { fileName?: unknown; hostId?: unknown; path: string },
  onDialogOpen?: unknown,
): Promise<string> {
  const hostId =
    typeof request.hostId === "string" && request.hostId.trim().length > 0
      ? request.hostId
      : "local";
  const filePath = request.path;
  const originalGetMetadata = Reflect.get(
    proxyTarget,
    "getMetadata",
    proxyTarget,
  );
  const originalRead = Reflect.get(proxyTarget, "read", proxyTarget);

  let canonicalPath: string | null = null;
  if (typeof originalGetMetadata === "function") {
    const metadata = await awaitDisposable(
      Reflect.apply(originalGetMetadata as (...args: unknown[]) => unknown, proxyTarget, [
        {
          hostId,
          path: filePath,
          includeCanonicalPath: true,
        },
      ]),
    );
    if (!isRecord(metadata) || metadata.kind !== "file") {
      throw new Error("Save source is not a regular file");
    }
    if (
      typeof metadata.canonicalPath === "string" &&
      metadata.canonicalPath.length > 0
    ) {
      canonicalPath = metadata.canonicalPath;
    }
  }

  const downloadName = sanitizeDownloadFileName(
    request.fileName,
    filePath || canonicalPath,
  );

  if (canonicalPath) {
    invokeCallbackSafely(onDialogOpen);
    triggerBrowserUrlDownload(
      buildBackendDownloadUrl(canonicalPath, downloadName),
      downloadName,
    );
    return downloadName;
  }

  if (typeof originalRead === "function") {
    const readResult = await awaitDisposable(
      Reflect.apply(originalRead as (...args: unknown[]) => unknown, proxyTarget, [
        {
          hostId,
          path: filePath,
          representation: "blob",
        },
      ]),
    );
    let bytes: Uint8Array<ArrayBuffer>;
    if (isRecord(readResult) && typeof readResult.blob === "string") {
      bytes = decodeBase64ToBytes(readResult.blob);
    } else if (isRecord(readResult) && typeof readResult.text === "string") {
      const encoded = new TextEncoder().encode(readResult.text);
      bytes = toOwnedUint8Array(encoded);
    } else {
      throw new Error("File contents are unavailable");
    }
    invokeCallbackSafely(onDialogOpen);
    triggerBrowserBlobDownload(
      new Blob([bytes], { type: "application/octet-stream" }),
      downloadName,
    );
    return downloadName;
  }

  if (hostId === "local") {
    const downloadUrl = buildBackendDownloadUrl(filePath, downloadName);
    const headResponse = await fetch(downloadUrl, { method: "HEAD" });
    if (!headResponse.ok) {
      throw new Error(
        `File download failed (HTTP ${headResponse.status})`,
      );
    }
    invokeCallbackSafely(onDialogOpen);
    triggerBrowserUrlDownload(downloadUrl, downloadName);
    return downloadName;
  }

  throw new Error("File downloads are unavailable");
}

export function wrapWorkspaceFilesService(service: unknown): unknown {
  if (
    !service ||
    (typeof service !== "object" && typeof service !== "function")
  ) {
    return service;
  }

  const target = service as Record<PropertyKey, unknown>;

  const saveCopy = withDispose(
    (request: unknown, onDialogOpen?: unknown): Promise<{ path: string | null }> => {
      const promise = (async () => {
        if (!isRecord(request)) {
          throw new Error("Invalid saveCopy request");
        }

        if ("bytes" in request && request.bytes != null) {
          const bytes = toOwnedUint8Array(request.bytes);
          const downloadName = sanitizeDownloadFileName(request.fileName);
          invokeCallbackSafely(onDialogOpen);
          triggerBrowserBlobDownload(
            new Blob([bytes], { type: "application/octet-stream" }),
            downloadName,
          );
          return withDispose({ path: downloadName });
        }

        if (typeof request.path === "string" && request.path.length > 0) {
          const downloadName = await downloadWorkspaceFilePath(
            target,
            {
              fileName: request.fileName,
              hostId: request.hostId,
              path: request.path,
            },
            onDialogOpen,
          );
          return withDispose({ path: downloadName });
        }

        throw new Error("Invalid saveCopy request");
      })();

      return withDispose(promise);
    },
  );

  const downloadCopy = withDispose((request: unknown): Promise<string> => {
    const promise = (async () => {
      if (
        !isRecord(request) ||
        typeof request.path !== "string" ||
        request.path.length === 0
      ) {
        throw new Error("Invalid downloadCopy request");
      }

      return await downloadWorkspaceFilePath(target, {
        fileName: request.fileName,
        hostId: request.hostId,
        path: request.path,
      });
    })();

    return withDispose(promise);
  });

  const saveStream = withDispose(
    (request: unknown): Promise<{ path: string | null }> => {
      const promise = (async () => {
        if (!isRecord(request)) {
          throw new Error("Invalid saveStream request");
        }

        const downloadName = sanitizeDownloadFileName(request.fileName);
        const chunks: BlobPart[] = [];
        const source = request.source;

        if (
          source &&
          (typeof source === "object" || typeof source === "function") &&
          typeof Reflect.get(source, "readChunk", source) === "function"
        ) {
          const readChunk = Reflect.get(source, "readChunk", source) as () => unknown;
          for (;;) {
            const chunk = await awaitDisposable(
              Reflect.apply(readChunk, source, []),
            );
            if (chunk == null) {
              break;
            }
            chunks.push(toOwnedUint8Array(chunk));
          }
        } else if (typeof request.getDownloadRequest === "function") {
          const downloadRequest = await awaitDisposable(
            Reflect.apply(
              request.getDownloadRequest as () => unknown,
              request,
              [],
            ),
          );
          if (
            isRecord(downloadRequest) &&
            typeof downloadRequest.url === "string"
          ) {
            const headers = isRecord(downloadRequest.headers)
              ? (downloadRequest.headers as Record<string, string>)
              : undefined;
            const response = await fetch(downloadRequest.url, {
              method: "GET",
              headers,
            });
            if (!response.ok) {
              throw new Error(
                `File download failed (HTTP ${response.status})`,
              );
            }
            chunks.push(await response.blob());
          } else {
            throw new Error("Download stream source is unavailable");
          }
        } else {
          throw new Error("Download stream source is unavailable");
        }

        triggerBrowserBlobDownload(
          new Blob(chunks, { type: "application/octet-stream" }),
          downloadName,
        );
        return withDispose({ path: downloadName });
      })();

      return withDispose(promise);
    },
  );

  return new Proxy(target, {
    get(proxyTarget, prop) {
      if (prop === "saveCopy") {
        return saveCopy;
      }
      if (prop === "downloadCopy") {
        return downloadCopy;
      }
      if (prop === "saveStream") {
        return saveStream;
      }
      return Reflect.get(proxyTarget, prop, proxyTarget);
    },
  });
}

export function wrapArtifactSessionsService(service: unknown): unknown {
  if (
    !service ||
    (typeof service !== "object" && typeof service !== "function")
  ) {
    return service;
  }

  const target = service as Record<PropertyKey, unknown>;

  const performNativeFileAction = withDispose((request: unknown): Promise<unknown> => {
    const promise = (async () => {
      if (
        isRecord(request) &&
        isRecord(request.action) &&
        request.action.type === "download-copy"
      ) {
        const originalReadSnapshot = Reflect.get(
          target,
          "readSnapshot",
          target,
        );
        if (typeof originalReadSnapshot === "function") {
          const snapshot = await awaitDisposable(
            Reflect.apply(
              originalReadSnapshot as (...args: unknown[]) => unknown,
              target,
              [
                {
                  artifactRef: request.artifactRef,
                  threadId: request.threadId,
                },
              ],
            ),
          );
          if (
            isRecord(snapshot) &&
            snapshot.status === "ready" &&
            snapshot.bytes != null
          ) {
            const downloadName = sanitizeDownloadFileName(snapshot.fileName);
            const contentType =
              typeof snapshot.contentType === "string" &&
              snapshot.contentType.length > 0
                ? snapshot.contentType
                : "application/octet-stream";
            triggerBrowserBlobDownload(
              new Blob([toOwnedUint8Array(snapshot.bytes)], {
                type: contentType,
              }),
              downloadName,
            );
            return withDispose({
              status: "completed",
              downloadPath: downloadName,
            });
          }
        }
      }

      const originalPerform = Reflect.get(
        target,
        "performNativeFileAction",
        target,
      );
      if (typeof originalPerform !== "function") {
        return withDispose({ status: "failed", reason: "action-failed" });
      }

      const result = await awaitDisposable(
        Reflect.apply(
          originalPerform as (...args: unknown[]) => unknown,
          target,
          [request],
        ),
      );
      if (
        isRecord(request) &&
        isRecord(request.action) &&
        request.action.type === "download-copy" &&
        isRecord(result) &&
        result.status === "completed" &&
        typeof result.downloadPath === "string" &&
        result.downloadPath.length > 0
      ) {
        const downloadName = sanitizeDownloadFileName(
          undefined,
          result.downloadPath,
        );
        triggerBrowserUrlDownload(
          buildBackendDownloadUrl(result.downloadPath, downloadName),
          downloadName,
        );
      }
      return result;
    })();

    return withDispose(promise);
  });

  return new Proxy(target, {
    get(proxyTarget, prop) {
      if (prop === "performNativeFileAction") {
        return performNativeFileAction;
      }
      return Reflect.get(proxyTarget, prop, proxyTarget);
    },
  });
}
