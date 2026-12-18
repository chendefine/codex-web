export type NotificationPermissionStatus =
  | "enabled"
  | "disabled"
  | "not-determined"
  | null;

export type NotificationHandoffOutcome =
  | "os-prompt-granted"
  | "settings-opened"
  | undefined;

export type BrowserNotificationLike = {
  onclick: ((event?: unknown) => void) | null;
  onclose: ((event?: unknown) => void) | null;
  close(): void;
};

export type BrowserNotificationConstructor = {
  readonly permission: NotificationPermission;
  requestPermission(): Promise<NotificationPermission>;
  new (title: string, options?: NotificationOptions): BrowserNotificationLike;
};

export type BrowserFocusWindowLike = {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
  focus?(): void;
  isSecureContext?: boolean;
};

export type BrowserFocusDocumentLike = {
  readonly visibilityState: DocumentVisibilityState | string;
  hasFocus(): boolean;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
};

export type NotificationActionEvent = {
  id: string | null;
  type: "open";
  reply: string | null;
};

export type NotificationShowPayload = {
  body?: unknown;
  conversationId?: unknown;
  deduplicate?: unknown;
  hostId?: unknown;
  iconDataUrl?: unknown;
  id?: unknown;
  kind?: unknown;
  messageCreatedAt?: unknown;
  navigationPath?: unknown;
  title?: unknown;
};

export type NotificationHideFilter = {
  conversationId?: unknown;
  messageCreatedAtOrBefore?: unknown;
  navigationPath?: unknown;
  notificationId?: unknown;
};

type ActiveNotificationEntry = {
  conversationId?: string;
  id: string;
  messageCreatedAt?: string | number;
  navigationPath?: string;
  notification: BrowserNotificationLike;
};

type BrowserWindowFocusState = {
  isFocused: boolean;
  isVisible: boolean;
};

const MAX_DELIVERED_NOTIFICATION_IDS = 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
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

function getDefaultNotificationCtor():
  | BrowserNotificationConstructor
  | undefined {
  return typeof Notification === "undefined"
    ? undefined
    : (Notification as unknown as BrowserNotificationConstructor);
}

function getDefaultIsSecureContext(): boolean {
  if (typeof globalThis === "undefined") {
    return true;
  }
  return (globalThis as { isSecureContext?: boolean }).isSecureContext !== false;
}

export function isBrowserNotificationSupported(options?: {
  NotificationCtor?: BrowserNotificationConstructor;
  isSecureContext?: boolean;
}): boolean {
  const ctor =
    options && "NotificationCtor" in options
      ? options.NotificationCtor
      : getDefaultNotificationCtor();
  const isSecureContext =
    options && "isSecureContext" in options
      ? options.isSecureContext !== false
      : getDefaultIsSecureContext();
  return typeof ctor === "function" && isSecureContext;
}

export function mapBrowserNotificationPermission(
  permission: NotificationPermission | string | undefined,
): NotificationPermissionStatus {
  switch (permission) {
    case "granted":
      return "enabled";
    case "denied":
      return "disabled";
    case "default":
      return "not-determined";
    default:
      return null;
  }
}

function safeCall(fn: unknown, ...args: unknown[]): void {
  if (typeof fn !== "function") {
    return;
  }
  try {
    Reflect.apply(fn as (...callArgs: unknown[]) => unknown, undefined, args);
  } catch (error) {
    console.error("[codex-web] notification callback failed", error);
  }
}

function parseComparableTimestamp(value: string | number): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function compareCreatedAt(
  a: string | number,
  b: string | number,
): number {
  const parsedA = parseComparableTimestamp(a);
  const parsedB = parseComparableTimestamp(b);
  if (parsedA !== null && parsedB !== null) {
    return parsedA - parsedB;
  }
  const strA = String(a);
  const strB = String(b);
  return strA < strB ? -1 : strA > strB ? 1 : 0;
}

function navigationPathMatches(entryPath: string, filterPath: string): boolean {
  if (entryPath === filterPath) {
    return true;
  }
  if (!entryPath.includes("?")) {
    const filterBase = filterPath.split("?")[0];
    return entryPath === filterBase;
  }
  return false;
}

export type BrowserWindowFocusController = {
  getFocusState(): BrowserWindowFocusState;
  emitFocusState(force?: boolean): BrowserWindowFocusState;
  installListeners(): () => void;
  wrapDesktopWindowService(service: unknown): unknown;
};

export function createBrowserWindowFocusController(options: {
  doc?: BrowserFocusDocumentLike;
  emitViewMessage: (message: Record<string, unknown>) => void;
  now?: () => number;
  win?: BrowserFocusWindowLike;
}): BrowserWindowFocusController {
  const win =
    options.win ??
    (typeof window !== "undefined"
      ? (window as unknown as BrowserFocusWindowLike)
      : undefined);
  const doc =
    options.doc ??
    (typeof document !== "undefined"
      ? (document as unknown as BrowserFocusDocumentLike)
      : undefined);
  const now = options.now ?? (() => Date.now());

  let lastState: BrowserWindowFocusState | undefined;
  let installed = false;

  function getFocusState(): BrowserWindowFocusState {
    const isVisible = doc ? doc.visibilityState === "visible" : true;
    const isFocused = isVisible && (doc ? doc.hasFocus() : true);
    return { isFocused, isVisible };
  }

  function emitFocusState(force = false): BrowserWindowFocusState {
    const next = getFocusState();
    if (
      !force &&
      lastState?.isFocused === next.isFocused &&
      lastState.isVisible === next.isVisible
    ) {
      return next;
    }

    lastState = next;
    options.emitViewMessage({
      type: "electron-window-focus-changed",
      isFocused: next.isFocused,
      isVisible: next.isVisible,
      ...(next.isFocused ? {} : { occurredAtMs: now() }),
    });
    return next;
  }

  const handleFocusChange = (): void => {
    emitFocusState(false);
  };

  function installListeners(): () => void {
    if (installed) {
      return () => undefined;
    }
    installed = true;
    win?.addEventListener("focus", handleFocusChange);
    win?.addEventListener("blur", handleFocusChange);
    doc?.addEventListener("visibilitychange", handleFocusChange);

    return () => {
      if (!installed) {
        return;
      }
      installed = false;
      win?.removeEventListener("focus", handleFocusChange);
      win?.removeEventListener("blur", handleFocusChange);
      doc?.removeEventListener("visibilitychange", handleFocusChange);
    };
  }

  function wrapDesktopWindowService(service: unknown): unknown {
    const target =
      service && (typeof service === "object" || typeof service === "function")
        ? (service as Record<PropertyKey, unknown>)
        : {};

    const requestFocusState = withDispose((): Promise<void> => {
      emitFocusState(true);
      return withDispose(Promise.resolve(undefined));
    });

    return new Proxy(target, {
      get(proxyTarget, prop) {
        if (prop === "requestFocusState") {
          return requestFocusState;
        }
        return Reflect.get(proxyTarget, prop, proxyTarget);
      },
    });
  }

  return {
    getFocusState,
    emitFocusState,
    installListeners,
    wrapDesktopWindowService,
  };
}

export function wrapNotificationsService(
  service: unknown,
  options: {
    NotificationCtor?: BrowserNotificationConstructor;
    emitViewMessage: (message: Record<string, unknown>) => void;
    getIsFocused: () => boolean;
    isSecureContext?: boolean;
    win?: Pick<BrowserFocusWindowLike, "focus">;
  },
): unknown {
  const target =
    service && (typeof service === "object" || typeof service === "function")
      ? (service as Record<PropertyKey, unknown>)
      : {};

  const activeNotifications = new Map<string, ActiveNotificationEntry>();
  const deliveredNotificationIds = new Set<string>();
  let fallbackIdCounter = 0;

  function resolveNotificationCtor():
    | BrowserNotificationConstructor
    | undefined {
    return "NotificationCtor" in options
      ? options.NotificationCtor
      : getDefaultNotificationCtor();
  }

  function resolveIsSecureContext(): boolean {
    return "isSecureContext" in options
      ? options.isSecureContext !== false
      : getDefaultIsSecureContext();
  }

  function resolveWindow(): Pick<BrowserFocusWindowLike, "focus"> | undefined {
    return options.win ?? (typeof window !== "undefined" ? window : undefined);
  }

  function closeAndDeleteEntry(key: string): void {
    const entry = activeNotifications.get(key);
    if (!entry) {
      return;
    }
    activeNotifications.delete(key);
    try {
      entry.notification.close();
    } catch {
      // Ignore close failures on already-dismissed browser notifications.
    }
  }

  function emitNavigation(
    path: string,
    state: unknown,
    payload: NotificationShowPayload,
  ): void {
    const hostId =
      typeof payload.hostId === "string" ? payload.hostId : undefined;
    const conversationId =
      typeof payload.conversationId === "string"
        ? payload.conversationId
        : undefined;
    options.emitViewMessage({
      type: "navigate-to-route",
      path,
      ...(state !== undefined ? { state } : {}),
      ...(hostId && conversationId
        ? { notificationThread: { hostId, conversationId } }
        : {}),
    });
  }

  const show = withDispose(
    (
      rawPayload: unknown,
      onAction?: (action: NotificationActionEvent) => unknown,
      onShown?: (appFocused: boolean) => void,
      onNotShown?: (reason: string) => void,
    ): Promise<void> => {
      if (!isRecord(rawPayload) || typeof rawPayload.title !== "string") {
        safeCall(onNotShown, "error");
        return withDispose(Promise.resolve(undefined));
      }
      const title = rawPayload.title;
      const payload = rawPayload as NotificationShowPayload;

      const ctor = resolveNotificationCtor();
      if (typeof ctor !== "function" || !resolveIsSecureContext()) {
        safeCall(onNotShown, "unsupported");
        return withDispose(Promise.resolve(undefined));
      }

      if (ctor.permission !== "granted") {
        safeCall(onNotShown, "disabled");
        return withDispose(Promise.resolve(undefined));
      }

      const id = typeof payload.id === "string" ? payload.id : undefined;
      if (payload.deduplicate === true && id) {
        if (deliveredNotificationIds.has(id)) {
          safeCall(onNotShown, "duplicate");
          return withDispose(Promise.resolve(undefined));
        }
        deliveredNotificationIds.add(id);
        if (deliveredNotificationIds.size > MAX_DELIVERED_NOTIFICATION_IDS) {
          const oldest = deliveredNotificationIds.values().next().value;
          if (oldest !== undefined) {
            deliveredNotificationIds.delete(oldest);
          }
        }
      }

      const entryKey =
        id ?? `codex_web_notification_${(fallbackIdCounter += 1)}`;
      if (activeNotifications.has(entryKey)) {
        closeAndDeleteEntry(entryKey);
      }

      const notificationOptions: NotificationOptions = {
        body: typeof payload.body === "string" ? payload.body : undefined,
        tag: id,
        ...(typeof payload.iconDataUrl === "string" &&
        payload.iconDataUrl.length > 0
          ? { icon: payload.iconDataUrl }
          : {}),
      };

      let webNotification: BrowserNotificationLike;
      try {
        webNotification = new ctor(title, notificationOptions);
      } catch (error) {
        console.error("[codex-web] failed to show notification", error);
        safeCall(onNotShown, "error");
        return withDispose(Promise.resolve(undefined));
      }

      const conversationId =
        typeof payload.conversationId === "string"
          ? payload.conversationId
          : undefined;
      const navigationPath =
        typeof payload.navigationPath === "string"
          ? payload.navigationPath
          : undefined;
      const messageCreatedAt =
        typeof payload.messageCreatedAt === "string" ||
        typeof payload.messageCreatedAt === "number"
          ? payload.messageCreatedAt
          : undefined;

      activeNotifications.set(entryKey, {
        id: entryKey,
        notification: webNotification,
        conversationId,
        navigationPath,
        messageCreatedAt,
      });

      webNotification.onclose = () => {
        const current = activeNotifications.get(entryKey);
        if (current?.notification === webNotification) {
          activeNotifications.delete(entryKey);
        }
      };

      webNotification.onclick = () => {
        resolveWindow()?.focus?.();
        closeAndDeleteEntry(entryKey);

        if (typeof onAction !== "function") {
          if (navigationPath) {
            emitNavigation(navigationPath, undefined, payload);
          }
          return;
        }

        void Promise.resolve()
          .then(() =>
            onAction({
              id: null,
              type: "open",
              reply: null,
            }),
          )
          .then(
            (navigation) => {
              if (
                isRecord(navigation) &&
                typeof navigation.path === "string" &&
                navigation.path.length > 0
              ) {
                emitNavigation(navigation.path, navigation.state, payload);
              }
            },
            (error) => {
              console.error(
                "[codex-web] notification click action failed",
                error,
              );
              if (navigationPath) {
                emitNavigation(navigationPath, undefined, payload);
              }
            },
          );
      };

      safeCall(onShown, options.getIsFocused());
      return withDispose(Promise.resolve(undefined));
    },
  );

  const hide = withDispose((rawFilter: unknown): Promise<void> => {
    if (!isRecord(rawFilter)) {
      return withDispose(Promise.resolve(undefined));
    }
    const filter = rawFilter as NotificationHideFilter;

    if (typeof filter.notificationId === "string") {
      closeAndDeleteEntry(filter.notificationId);
      return withDispose(Promise.resolve(undefined));
    }

    const filterConversationId =
      typeof filter.conversationId === "string"
        ? filter.conversationId
        : undefined;
    const filterNavigationPath =
      typeof filter.navigationPath === "string"
        ? filter.navigationPath
        : undefined;
    const createdAtOrBefore =
      typeof filter.messageCreatedAtOrBefore === "string" ||
      typeof filter.messageCreatedAtOrBefore === "number"
        ? filter.messageCreatedAtOrBefore
        : undefined;

    for (const [key, entry] of Array.from(activeNotifications.entries())) {
      let shouldDismiss = false;

      if (filterConversationId && entry.conversationId === filterConversationId) {
        if (createdAtOrBefore === undefined) {
          shouldDismiss = true;
        } else if (
          entry.messageCreatedAt !== undefined &&
          compareCreatedAt(entry.messageCreatedAt, createdAtOrBefore) <= 0
        ) {
          shouldDismiss = true;
        }
      }

      if (
        !shouldDismiss &&
        filterNavigationPath &&
        entry.navigationPath &&
        navigationPathMatches(entry.navigationPath, filterNavigationPath)
      ) {
        shouldDismiss = true;
      }

      if (shouldDismiss) {
        closeAndDeleteEntry(key);
      }
    }

    return withDispose(Promise.resolve(undefined));
  });

  return new Proxy(target, {
    get(proxyTarget, prop) {
      if (prop === "show") {
        return show;
      }
      if (prop === "hide") {
        return hide;
      }
      return Reflect.get(proxyTarget, prop, proxyTarget);
    },
  });
}

export function wrapSystemPermissionsService(
  service: unknown,
  options?: {
    NotificationCtor?: BrowserNotificationConstructor;
    isSecureContext?: boolean;
  },
): unknown {
  const target =
    service && (typeof service === "object" || typeof service === "function")
      ? (service as Record<PropertyKey, unknown>)
      : {};

  let activeHandoff:
    | { id: string | null; canObserveReturn: boolean }
    | undefined;

  function resolveNotificationCtor():
    | BrowserNotificationConstructor
    | undefined {
    return options && "NotificationCtor" in options
      ? options.NotificationCtor
      : getDefaultNotificationCtor();
  }

  function resolveIsSecureContext(): boolean {
    return options && "isSecureContext" in options
      ? options.isSecureContext !== false
      : getDefaultIsSecureContext();
  }

  function readStatus(): NotificationPermissionStatus {
    const ctor = resolveNotificationCtor();
    if (typeof ctor !== "function" || !resolveIsSecureContext()) {
      return null;
    }
    return mapBrowserNotificationPermission(ctor.permission);
  }

  const getNotificationPermissionStatus = withDispose(
    (correlationId?: string): Promise<NotificationPermissionStatus> => {
      const promise = (async (): Promise<NotificationPermissionStatus> => {
        if (correlationId == null) {
          return readStatus();
        }
        const handoff = activeHandoff;
        if (!handoff || handoff.id !== correlationId || !handoff.canObserveReturn) {
          return null;
        }
        return readStatus();
      })();
      return withDispose(promise);
    },
  );

  const openNotificationSettings = withDispose(
    (correlationId?: string): Promise<NotificationHandoffOutcome> => {
      const promise = (async (): Promise<NotificationHandoffOutcome> => {
        const ctor = resolveNotificationCtor();
        if (typeof ctor !== "function" || !resolveIsSecureContext()) {
          return undefined;
        }

        const currentStatus = mapBrowserNotificationPermission(ctor.permission);
        if (currentStatus === "enabled") {
          activeHandoff = undefined;
          return undefined;
        }

        if (currentStatus === "not-determined") {
          activeHandoff = undefined;
          const result = await ctor.requestPermission();
          return result === "granted" ? "os-prompt-granted" : undefined;
        }

        if (currentStatus === "disabled") {
          activeHandoff = {
            id: correlationId ?? null,
            canObserveReturn: true,
          };
          return correlationId != null ? "settings-opened" : undefined;
        }

        return undefined;
      })();
      return withDispose(promise);
    },
  );

  const fallbackRequestMicrophoneAccess = withDispose(
    (): Promise<{
      requestResult: "not_requested";
      statusAfter: "unknown";
      statusBefore: "unknown";
    }> =>
      withDispose(
        Promise.resolve({
          statusBefore: "unknown" as const,
          statusAfter: "unknown" as const,
          requestResult: "not_requested" as const,
        }),
      ),
  );

  const fallbackAsyncNoop = withDispose((): Promise<void> =>
    withDispose(Promise.resolve(undefined)),
  );

  return new Proxy(target, {
    get(proxyTarget, prop) {
      if (prop === "getNotificationPermissionStatus") {
        return getNotificationPermissionStatus;
      }
      if (prop === "openNotificationSettings") {
        return openNotificationSettings;
      }

      const existing = Reflect.get(proxyTarget, prop, proxyTarget);
      if (existing !== undefined) {
        return existing;
      }

      // Host systemPermissions is null on Linux; provide safe fallbacks so
      // optional-chained callers on systemPermissions do not throw.
      if (prop === "requestMicrophoneAccess") {
        return fallbackRequestMicrophoneAccess;
      }
      if (
        prop === "openMicrophoneSettings" ||
        prop === "openAccessibilitySettings" ||
        prop === "showPermissionSettingsAppInFinder"
      ) {
        return fallbackAsyncNoop;
      }

      return undefined;
    },
  });
}
