import { serialize, deserialize } from "@ungap/structured-clone";
import electronVersions from "../electron-versions.json";
import {
  mapBrowserPathToInitialRoute,
  mapMemoryPathToBrowserPath,
} from "./routes";
import {
  handleLocalFilePickerMessage,
  isLocalFilePickerMessage,
  wrapArtifactSessionsService,
  wrapWorkspaceFilesService,
} from "./files";
import {
  createBrowserWindowFocusController,
  isBrowserNotificationSupported,
  wrapNotificationsService,
  wrapSystemPermissionsService,
} from "./notifications";
import {
  openSelectWorkspaceRootDialog,
  type WorkspaceDirectoryEntries,
} from "./workspace-root-dialog";

type IpcListener = (event: unknown, ...args: unknown[]) => void;

type RendererToMainMessage =
  | {
      type: "ipc-renderer-invoke";
      requestId: string;
      channel: string;
      args: unknown[];
    }
  | {
      type: "ipc-renderer-post-message";
      channel: string;
      message: unknown;
      portIds: string[];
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
      type: "ipc-renderer-send";
      channel: string;
      args: unknown[];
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
    };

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
    }
  | MainToRendererMessage;

const INITIAL_RECONNECT_DELAY_MS = 250;
const MAX_RECONNECT_DELAY_MS = 5_000;
const ACK_FLUSH_DELAY_MS = 200;
const ACK_FLUSH_FRAME_INTERVAL = 32;
const LIVENESS_PROBE_TIMEOUT_MS = 3_000;

function generateSessionId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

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

type MemoryNavigationChange = {
  action: "POP" | "PUSH" | "REPLACE";
  delta: number;
  location: {
    hash: string;
    key: string;
    pathname: string;
    search: string;
    state: unknown;
  };
};

type StatsigGateEvaluation = {
  name: string;
  value: boolean;
  [key: string]: unknown;
};

type ElectronShimState = {
  services?: Record<string, unknown>;
  wrapServices?: (
    appServices: Record<string, unknown>,
  ) => Record<string, unknown>;
  initialRoute?: string;
  initialSidebarState?: boolean;
  closeSidebar?: () => void;
  onMemoryNavigationChanged?: (navigation: MemoryNavigationChange) => void;
  overrideAdapter?: {
    getGateOverride?: (
      evaluation: StatsigGateEvaluation,
      ...args: unknown[]
    ) => StatsigGateEvaluation | null;
  };
};

declare global {
  interface Window {
    __ELECTRON_SHIM__?: ElectronShimState;
  }
}

declare const __CODEX_APP_VERSION__: string;

const sessionId = generateSessionId();
let requestCounter = 0;
let socket: WebSocket | null = null;
let socketReady = false;
let hasConnectedOnce = false;
let sessionExpired = false;
let reconnectTimeoutId: number | null = null;
let reconnectAttempt = 0;
let nextClientSeq = 0;
let lastServerSeq = 0;
let lastAckedClientSeq = 0;
let unackedServerFrames = 0;
let ackTimerId: number | null = null;
let pingCounter = 0;
let pingTimeoutId: number | null = null;
const pendingBatch: RendererToMainMessage[] = [];
let batchScheduled = false;
const outbox: Array<{ seq: number; payload: string }> = [];
const pendingInvokes = new Map<
  string,
  {
    reject: (reason?: unknown) => void;
    resolve: (value: unknown) => void;
  }
>();
const pendingDirectoryEntries = new Map<
  string,
  {
    reject: (reason?: unknown) => void;
    resolve: (value: WorkspaceDirectoryEntries) => void;
  }
>();
const rendererListeners = new Map<string, Set<IpcListener>>();
const messagePorts = new Map<string, MessagePort>();

function unimplemented(method: string): never {
  debugger;
  throw new Error(`[electron-stub] ${method} is not implemented`);
}

export function emitRendererEvent(
  channel: string,
  args: unknown[],
  ports: MessagePort[] = [],
): void {
  const listeners = rendererListeners.get(channel);
  if (!listeners || listeners.size === 0) {
    return;
  }
  const event = { sender: null, ports };
  for (const listener of listeners) {
    listener(event, ...args);
  }
}

function bindMessagePort(portId: string, port: MessagePort): void {
  if (messagePorts.has(portId))
    throw new Error("Duplicate transferred MessagePort id");
  messagePorts.set(portId, port);
  port.addEventListener("message", (event) => {
    const encoded = encodeTransferValue(event.data);
    enqueueMessage({
      type: "message-port-message",
      portId,
      data: encoded.data,
      ...(encoded.rawJson ? { rawJson: true } : {}),
      portIds: exportMessagePorts(event.ports),
    });
  });
  const close = () => {
    if (messagePorts.delete(portId)) {
      port.close();
      enqueueMessage({ type: "message-port-close", portId });
    }
  };
  port.addEventListener("messageerror", close);
  port.addEventListener("close", close);
  port.start();
}

function exportMessagePorts(ports: readonly Transferable[]): string[] {
  return ports.map((port) => {
    if (!(port instanceof MessagePort)) {
      throw new TypeError(
        "Only MessagePort transfers are supported by the browser IPC bridge.",
      );
    }
    const portId = `message_port_${nextRequestId()}`;
    bindMessagePort(portId, structuredClone(port, { transfer: [port] }));
    return portId;
  });
}

function importMessagePorts(ids: string[]): MessagePort[] {
  return ids.map((id) => {
    const channel = new MessageChannel();
    bindMessagePort(id, channel.port1);
    return channel.port2;
  });
}

function handleIncomingMessage(message: MainToRendererMessage): void {
  if (message.type === "ipc-main-post-message") {
    emitRendererEvent(
      message.channel,
      [decodeTransferValue(message.message, message.rawJson)],
      importMessagePorts(message.portIds),
    );
    return;
  }

  if (message.type === "ipc-main-event") {
    emitRendererEvent(message.channel, message.args);
    return;
  }

  if (message.type === "ipc-renderer-invoke-result") {
    const pending = pendingInvokes.get(message.requestId);
    if (!pending) {
      return;
    }
    pendingInvokes.delete(message.requestId);
    if (message.ok) {
      pending.resolve(message.result);
      return;
    }
    pending.reject(new Error(message.errorMessage));
    return;
  }

  if (message.type === "message-port-message") {
    messagePorts
      .get(message.portId)
      ?.postMessage(
        decodeTransferValue(message.data, message.rawJson),
        importMessagePorts(message.portIds),
      );
    return;
  }

  if (message.type === "message-port-close") {
    const port = messagePorts.get(message.portId);
    messagePorts.delete(message.portId);
    port?.close();
    return;
  }

  if (message.type === "workspace-directory-entries-result") {
    const pending = pendingDirectoryEntries.get(message.requestId);
    if (!pending) {
      return;
    }
    pendingDirectoryEntries.delete(message.requestId);
    if (message.ok) {
      pending.resolve(message.result);
      return;
    }
    pending.reject(new Error(message.errorMessage));
  }
}

function clearAckTimer(): void {
  if (ackTimerId !== null) {
    window.clearTimeout(ackTimerId);
    ackTimerId = null;
  }
}

function clearPingTimer(): void {
  if (pingTimeoutId !== null) {
    window.clearTimeout(pingTimeoutId);
    pingTimeoutId = null;
  }
}

function pruneOutbox(ack: number): void {
  if (!Number.isFinite(ack) || ack <= lastAckedClientSeq) {
    return;
  }
  lastAckedClientSeq = ack;
  while (outbox.length > 0 && outbox[0].seq <= ack) {
    outbox.shift();
  }
}

function sendAckNow(): void {
  clearAckTimer();
  unackedServerFrames = 0;
  if (socketReady && socket?.readyState === WebSocket.OPEN) {
    const packet: WireClientPacket = { type: "ipc-ack", ack: lastServerSeq };
    socket.send(JSON.stringify(packet));
  }
}

function scheduleAck(): void {
  unackedServerFrames += 1;
  if (unackedServerFrames >= ACK_FLUSH_FRAME_INTERVAL) {
    sendAckNow();
    return;
  }
  if (ackTimerId === null) {
    ackTimerId = window.setTimeout(() => {
      ackTimerId = null;
      sendAckNow();
    }, ACK_FLUSH_DELAY_MS);
  }
}

function flushPendingBatch(): void {
  batchScheduled = false;
  if (sessionExpired || pendingBatch.length === 0) {
    return;
  }
  const batch = pendingBatch.splice(0);
  const seq = ++nextClientSeq;
  const packet: WireClientPacket = {
    type: "ipc-frame",
    seq,
    ack: lastServerSeq,
    batch,
  };
  clearAckTimer();
  unackedServerFrames = 0;

  const payload = JSON.stringify(packet);
  outbox.push({ seq, payload });

  if (socketReady && socket?.readyState === WebSocket.OPEN) {
    socket.send(payload);
  } else {
    ensureSocket();
  }
}

function handleSessionExpired(): void {
  if (sessionExpired) {
    return;
  }
  sessionExpired = true;
  socketReady = false;
  clearAckTimer();
  clearPingTimer();
  if (reconnectTimeoutId !== null) {
    window.clearTimeout(reconnectTimeoutId);
    reconnectTimeoutId = null;
  }
  const error = new Error("Connection to Codex expired");
  for (const pending of pendingInvokes.values()) pending.reject(error);
  pendingInvokes.clear();
  for (const pending of pendingDirectoryEntries.values())
    pending.reject(error);
  pendingDirectoryEntries.clear();
  pendingBatch.length = 0;
  outbox.length = 0;
  for (const port of messagePorts.values()) {
    port.close();
  }
  messagePorts.clear();
  window.location.reload();
}

function handleServerPacket(packet: WireServerPacket): void {
  if (packet.type === "session-ready") {
    hasConnectedOnce = true;
    socketReady = true;
    reconnectAttempt = 0;
    pruneOutbox(packet.lastAck);
    if (socket?.readyState === WebSocket.OPEN) {
      for (const frame of outbox) {
        if (frame.seq > packet.lastAck) {
          socket.send(frame.payload);
        }
      }
    }
    if (pendingBatch.length > 0) {
      flushPendingBatch();
    }
    return;
  }

  if (packet.type === "session-expired") {
    handleSessionExpired();
    return;
  }

  if (packet.type === "ipc-pong") {
    return;
  }

  if (packet.type === "ipc-ack") {
    pruneOutbox(packet.ack);
    return;
  }

  if (packet.type === "ipc-frame") {
    pruneOutbox(packet.ack);
    if (packet.seq <= lastServerSeq) {
      scheduleAck();
      return;
    }
    lastServerSeq = packet.seq;
    scheduleAck();
    for (const msg of packet.batch) {
      handleIncomingMessage(msg);
    }
    return;
  }

  handleIncomingMessage(packet);
}

function scheduleReconnect(): void {
  if (sessionExpired || reconnectTimeoutId !== null) {
    return;
  }
  const delay = Math.min(
    INITIAL_RECONNECT_DELAY_MS * 2 ** reconnectAttempt,
    MAX_RECONNECT_DELAY_MS,
  );
  reconnectAttempt = Math.min(reconnectAttempt + 1, 6);
  reconnectTimeoutId = window.setTimeout(() => {
    reconnectTimeoutId = null;
    ensureSocket();
  }, delay);
}

function ensureSocket(): void {
  if (sessionExpired) {
    return;
  }
  if (
    socket &&
    (socket.readyState === WebSocket.OPEN ||
      socket.readyState === WebSocket.CONNECTING)
  ) {
    return;
  }

  const wsProto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const resumeFlag = hasConnectedOnce ? "1" : "0";
  const currentSocket = new WebSocket(
    `${wsProto}//${window.location.host}/__backend/ipc?sessionId=${encodeURIComponent(sessionId)}&resume=${resumeFlag}&lastAck=${lastServerSeq}`,
  );
  socket = currentSocket;
  socketReady = false;

  currentSocket.addEventListener("message", (event) => {
    if (socket !== currentSocket) {
      return;
    }
    clearPingTimer();
    try {
      const packet = JSON.parse(String(event.data)) as WireServerPacket;
      handleServerPacket(packet);
    } catch (error) {
      console.error(
        "[electron-stub] failed to parse IPC bridge message",
        error,
      );
    }
  });

  currentSocket.addEventListener("close", (event) => {
    if (socket !== currentSocket) {
      return;
    }
    socket = null;
    socketReady = false;
    clearAckTimer();
    clearPingTimer();
    if (sessionExpired) {
      return;
    }
    if (event.code === 4404) {
      handleSessionExpired();
      return;
    }
    if (document.visibilityState === "visible") {
      scheduleReconnect();
    }
  });

  currentSocket.addEventListener("error", () => {
    if (socket !== currentSocket) {
      return;
    }
    if (document.visibilityState === "visible") {
      scheduleReconnect();
    }
  });
}

function checkOrReconnectNow(): void {
  if (sessionExpired) {
    return;
  }
  if (reconnectTimeoutId !== null) {
    window.clearTimeout(reconnectTimeoutId);
    reconnectTimeoutId = null;
  }
  reconnectAttempt = 0;

  if (
    !socket ||
    socket.readyState === WebSocket.CLOSED ||
    socket.readyState === WebSocket.CLOSING
  ) {
    ensureSocket();
    return;
  }

  if (socket.readyState === WebSocket.OPEN) {
    const probedSocket = socket;
    clearPingTimer();
    try {
      const ping: WireClientPacket = { type: "ipc-ping", id: ++pingCounter };
      probedSocket.send(JSON.stringify(ping));
    } catch {
      if (socket === probedSocket) {
        socket = null;
        socketReady = false;
      }
      try {
        probedSocket.close();
      } catch {
        // ignore
      }
      ensureSocket();
      return;
    }

    pingTimeoutId = window.setTimeout(() => {
      pingTimeoutId = null;
      if (socket === probedSocket) {
        socket = null;
        socketReady = false;
        try {
          probedSocket.close();
        } catch {
          // ignore
        }
        ensureSocket();
      }
    }, LIVENESS_PROBE_TIMEOUT_MS);
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    checkOrReconnectNow();
  }
});
window.addEventListener("pageshow", () => {
  checkOrReconnectNow();
});
window.addEventListener("online", () => {
  checkOrReconnectNow();
});

function enqueueMessage(message: RendererToMainMessage): void {
  if (sessionExpired) {
    return;
  }
  pendingBatch.push(message);
  if (!batchScheduled) {
    batchScheduled = true;
    queueMicrotask(flushPendingBatch);
  }
}

function nextRequestId(): string {
  requestCounter += 1;
  return `ipc_bridge_${requestCounter}`;
}

function invokeMain(channel: string, args: unknown[]): Promise<unknown> {
  const requestId = nextRequestId();
  return new Promise((resolve, reject) => {
    pendingInvokes.set(requestId, { resolve, reject });
    enqueueMessage({
      type: "ipc-renderer-invoke",
      requestId,
      channel,
      args,
    });
  });
}

function addIpcListener(channel: string, listener: IpcListener): void {
  const listeners = rendererListeners.get(channel) ?? new Set<IpcListener>();
  listeners.add(listener);
  rendererListeners.set(channel, listeners);
}

function shouldCloseSidebarForMemoryPath(path: string): boolean {
  return (
    path === "/" ||
    path.startsWith("/local/") ||
    path === "/skills" ||
    path === "/automations"
  );
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isUnhandledAddWorkspaceRootOptionMessage(value: unknown): value is {
  root?: unknown;
  type: "electron-add-new-workspace-root-option";
} {
  return (
    isRecord(value) &&
    value.type === "electron-add-new-workspace-root-option" &&
    typeof value.root !== "string"
  );
}

function isOpenInBrowserMessage(value: unknown): value is {
  type: "open-in-browser";
  url: string;
} {
  return (
    isRecord(value) &&
    value.type === "open-in-browser" &&
    typeof value.url === "string"
  );
}

function requestWorkspaceDirectoryEntries(
  directoryPath: string | null,
): Promise<WorkspaceDirectoryEntries> {
  const requestId = nextRequestId();
  return new Promise((resolve, reject) => {
    pendingDirectoryEntries.set(requestId, { resolve, reject });
    enqueueMessage({
      type: "workspace-directory-entries-request",
      requestId,
      directoryPath,
      directoriesOnly: true,
    });
  });
}

function pickWorkspaceRootWithDialog(): Promise<void> {
  return openSelectWorkspaceRootDialog({
    listDirectory: requestWorkspaceDirectoryEntries,
    mode: "pick",
  }).then((root) => {
    if (root) {
      emitRendererEvent("codex_desktop:message-for-view", [
        { type: "workspace-root-option-picked", root },
      ]);
    }
  });
}

function wrapDesktopWorkspaceService(service: unknown): unknown {
  const target =
    service && (typeof service === "object" || typeof service === "function")
      ? (service as Record<PropertyKey, unknown>)
      : {};

  return new Proxy(target, {
    get(proxyTarget, prop) {
      if (prop === "pickRoot") {
        return async (_options?: unknown): Promise<void> => {
          await pickWorkspaceRootWithDialog();
        };
      }

      if (prop === "chooseDirectory") {
        return async (): Promise<string | null> => {
          return await openSelectWorkspaceRootDialog({
            listDirectory: requestWorkspaceDirectoryEntries,
            mode: "pick",
          });
        };
      }

      if (prop === "addRoot") {
        return async (options?: unknown): Promise<unknown> => {
          const originalAddRoot = Reflect.get(
            proxyTarget,
            "addRoot",
            proxyTarget,
          );
          if (typeof originalAddRoot !== "function") {
            return undefined;
          }

          if (
            isRecord(options) &&
            typeof options.root === "string" &&
            options.root.trim().length > 0
          ) {
            return await Reflect.apply(
              originalAddRoot as (...args: unknown[]) => unknown,
              proxyTarget,
              [options],
            );
          }

          const root = await openSelectWorkspaceRootDialog({
            listDirectory: requestWorkspaceDirectoryEntries,
            mode: "add",
          });
          if (!root) {
            return undefined;
          }

          return await Reflect.apply(
            originalAddRoot as (...args: unknown[]) => unknown,
            proxyTarget,
            [
              {
                ...(isRecord(options) ? options : {}),
                root,
              },
            ],
          );
        };
      }

      return Reflect.get(proxyTarget, prop, proxyTarget);
    },
  });
}

function wrapProjectlessWorkspaceService(service: unknown): unknown {
  if (
    !service ||
    (typeof service !== "object" && typeof service !== "function")
  ) {
    return service;
  }

  const target = service as Record<PropertyKey, unknown>;
  return new Proxy(target, {
    get(proxyTarget, prop) {
      if (prop === "chooseDirectory") {
        return async (): Promise<string | null> => {
          return await openSelectWorkspaceRootDialog({
            listDirectory: requestWorkspaceDirectoryEntries,
            mode: "pick",
          });
        };
      }

      return Reflect.get(proxyTarget, prop, proxyTarget);
    },
  });
}

const themeMediaQuery = matchMedia("(prefers-color-scheme: dark)");
const buildFlavor: "prod" | "dev" | "agent" | string = "prod";

const browserWindowFocus = createBrowserWindowFocusController({
  emitViewMessage(message) {
    emitRendererEvent("codex_desktop:message-for-view", [message]);
  },
});
browserWindowFocus.installListeners();

Object.assign(globalThis, {
  process: {
    argv: [],
    arch: "arm64",
    platform: "darwin",
    versions: { ...electronVersions },
  },
});

window.__ELECTRON_SHIM__ = ((): ElectronShimState => {
  const mobileMediaQuery = matchMedia("(max-width: 768px)");
  const initialRoute = mapBrowserPathToInitialRoute(
    window.location.pathname,
    window.location.search,
  );

  if (initialRoute.browserPath) {
    window.history.pushState(undefined, "", initialRoute.browserPath);
  }

  const electronShim: ElectronShimState = {
    // Keep device-local services in the browser while forwarding other services to the host.
    services: {
      clipboard: {
        async readText(): Promise<string> {
          return navigator.clipboard.readText();
        },
        async writeText(text: string): Promise<void> {
          await navigator.clipboard.writeText(text);
        },
      },
    },
    wrapServices(appServices) {
      const browserNotificationsSupported = isBrowserNotificationSupported();
      return {
        ...appServices,
        ...electronShim.services,
        // Disable Electron's native context menu so right-click menus (including
        // sidebar file actions like "Save as…") render in the browser via Radix UI.
        applicationMenu: undefined,
        desktopWindow: browserWindowFocus.wrapDesktopWindowService(
          appServices.desktopWindow,
        ),
        desktopWorkspace: wrapDesktopWorkspaceService(
          appServices.desktopWorkspace,
        ),
        notifications: wrapNotificationsService(appServices.notifications, {
          emitViewMessage(message) {
            emitRendererEvent("codex_desktop:message-for-view", [message]);
          },
          getIsFocused: () => browserWindowFocus.getFocusState().isFocused,
        }),
        notificationPermissionsSupported: browserNotificationsSupported,
        systemPermissions:
          browserNotificationsSupported || appServices.systemPermissions != null
            ? wrapSystemPermissionsService(appServices.systemPermissions)
            : appServices.systemPermissions,
        projectlessWorkspace: wrapProjectlessWorkspaceService(
          appServices.projectlessWorkspace,
        ),
        workspaceFiles: wrapWorkspaceFilesService(appServices.workspaceFiles),
        ...(appServices.artifactSessions
          ? {
              artifactSessions: wrapArtifactSessionsService(
                appServices.artifactSessions,
              ),
            }
          : {}),
      };
    },
    overrideAdapter: {
      getGateOverride(evaluation) {
        if (evaluation.name === "2911712394") {
          return {
            ...evaluation,
            value: true,
          };
        }

        if (evaluation.name === "1042620455") {
          // Remote control (Slingshot).
          return {
            ...evaluation,
            value: true,
          };
        }

        return null;
      },
    },
    initialRoute: initialRoute.memoryPath,
    initialSidebarState: !mobileMediaQuery.matches,
    onMemoryNavigationChanged(navigation) {
      const path = navigation.location.pathname;
      if (
        navigation.action !== "POP" &&
        mobileMediaQuery.matches &&
        shouldCloseSidebarForMemoryPath(path)
      ) {
        electronShim.closeSidebar?.();
      }

      const browserPath = mapMemoryPathToBrowserPath(path);
      if (browserPath == null) {
        return;
      }

      if (browserPath.titleChange) {
        document.title = browserPath.titleChange;
      }

      if (window.location.pathname === browserPath.path) {
        window.history.replaceState(undefined, "", browserPath.path);
        return;
      }

      window.history.pushState(undefined, "", browserPath.path);
    },
  };

  return electronShim;
})();

export const ipcRenderer = {
  invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    if (channel === "codex_desktop:message-from-view" && args.length === 1) {
      if (
        isRecord(args[0]) &&
        args[0].type === "electron-window-focus-request"
      ) {
        browserWindowFocus.emitFocusState(true);
        return Promise.resolve();
      }

      if (isOpenInBrowserMessage(args[0])) {
        window.open(args[0].url, "_blank", "noopener,noreferrer");
        // Forwarding this request would also open Desktop's browser panel.
        return Promise.resolve();
      }

      if (isLocalFilePickerMessage(args[0])) {
        return handleLocalFilePickerMessage(args[0]);
      }

      if (
        isRecord(args[0]) &&
        args[0].type === "electron-pick-workspace-root-option"
      ) {
        return pickWorkspaceRootWithDialog();
      }

      if (isUnhandledAddWorkspaceRootOptionMessage(args[0])) {
        const message = args[0];
        return openSelectWorkspaceRootDialog({
          listDirectory: requestWorkspaceDirectoryEntries,
        }).then((root) => {
          if (!root) {
            return undefined;
          }

          return invokeMain(channel, [{ ...message, root }]);
        });
      }
    }

    return invokeMain(channel, args);
  },
  on(channel: string, listener: IpcListener): unknown {
    addIpcListener(channel, listener);
    return this;
  },
  once(channel: string, listener: IpcListener): unknown {
    const wrapped: IpcListener = (event, ...args) => {
      this.removeListener(channel, wrapped);
      listener(event, ...args);
    };
    addIpcListener(channel, wrapped);
    return this;
  },
  addListener(channel: string, listener: IpcListener): unknown {
    addIpcListener(channel, listener);
    return this;
  },
  removeListener(channel: string, listener: IpcListener): unknown {
    rendererListeners.get(channel)?.delete(listener);
    return this;
  },
  off(channel: string, listener: IpcListener): unknown {
    return this.removeListener(channel, listener);
  },
  send(channel: string, ...args: unknown[]): void {
    enqueueMessage({
      type: "ipc-renderer-send",
      channel,
      args,
    });
  },
  postMessage(
    channel: string,
    message: unknown,
    transfer?: Transferable[],
  ): void {
    enqueueMessage({
      type: "ipc-renderer-post-message",
      channel,
      message,
      portIds: exportMessagePorts(transfer ?? []),
    });
  },
  sendSync(channel: string, ..._args: unknown[]): unknown {
    if (channel === "codex_desktop:get-preload-bootstrap-info") {
      return {
        buildFlavor,
        displays: [
          {
            widthDip: window.screen.width,
            heightDip: window.screen.height,
            scaleFactor: window.devicePixelRatio,
          },
        ],
        sentryInitOptions: {
          codexAppSessionId: "42626fde-7064-471f-b44d-b1a7ad849c7f",
          buildFlavor,
          buildNumber: null,
          appVersion: __CODEX_APP_VERSION__,
          enabled: false,
        },
        initialAppearance: {
          systemThemeVariant: themeMediaQuery.matches ? "dark" : "light",
          reducedMotionPreference: "system",
          opaqueWindowSurfaceEnabled: true,
        },
        initialSwitchStatus: null,
      };
    }

    if (channel === "codex_desktop:get-build-flavor") {
      return buildFlavor;
    }

    if (channel === "codex_desktop:get-uses-owl-app-shell") {
      return false;
    }

    if (channel === "codex_desktop:get-shared-object-snapshot") {
      return {
        host_config: { id: "local", display_name: "Local", kind: "local" },
        remote_ssh_connections: [],
        remote_wsl_connections: [],
        remote_control_connections_state: {
          available: false,
          accessRequired: false,
          authRequired: false,
          clientAuthorized: false,
        },
        local_remote_control_client_id: null,
        pending_worktrees: [],
      };
    }

    if (
      channel === "codex_desktop:get-initial-sidebar-bootstrap" ||
      channel === "codex_desktop:take-initial-switch-status"
    ) {
      return null;
    }

    if (channel === "codex_desktop:get-system-theme-variant") {
      return themeMediaQuery.matches ? "dark" : "light";
    }

    return unimplemented(`ipcRenderer.sendSync(${channel})`);
  },
};

ensureSocket();

export const contextBridge = {
  exposeInMainWorld(_key: string, _api: unknown): void {
    Reflect.set(window, _key, _api);
  },
};

export const webUtils = {
  getPathForFile(_file: File): string | null {
    return unimplemented("webUtils.getPathForFile");
  },
};

export const webFrame = {};
