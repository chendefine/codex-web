import assert from "node:assert/strict";
import test from "node:test";
import {
  createBrowserWindowFocusController,
  isBrowserNotificationSupported,
  wrapNotificationsService,
  wrapSystemPermissionsService,
  type BrowserNotificationConstructor,
  type BrowserNotificationLike,
} from "./notifications.ts";

class FakeEventTarget {
  private readonly listeners = new Map<string, Set<() => void>>();

  addEventListener(type: string, listener: () => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener();
    }
  }
}

function createFakeNotificationEnv(initialPermission: NotificationPermission) {
  let permission: NotificationPermission = initialPermission;
  let nextPermissionResult: NotificationPermission = initialPermission;
  let requestPermissionCalls = 0;

  type CreatedNotification = BrowserNotificationLike & {
    title: string;
    options?: NotificationOptions;
    closed: boolean;
  };

  const created: CreatedNotification[] = [];

  class FakeNotification implements BrowserNotificationLike {
    static get permission(): NotificationPermission {
      return permission;
    }

    static async requestPermission(): Promise<NotificationPermission> {
      requestPermissionCalls += 1;
      permission = nextPermissionResult;
      return permission;
    }

    onclick: ((event?: unknown) => void) | null = null;
    onclose: ((event?: unknown) => void) | null = null;
    closed = false;
    title: string;
    options?: NotificationOptions;

    constructor(title: string, options?: NotificationOptions) {
      this.title = title;
      this.options = options;
      created.push(this);
    }

    close(): void {
      if (this.closed) {
        return;
      }
      this.closed = true;
      this.onclose?.();
    }
  }

  return {
    NotificationCtor: FakeNotification as unknown as BrowserNotificationConstructor,
    created,
    setPermission(next: NotificationPermission) {
      permission = next;
    },
    setNextPermissionResult(next: NotificationPermission) {
      nextPermissionResult = next;
    },
    get requestPermissionCalls() {
      return requestPermissionCalls;
    },
  };
}

test("BrowserWindowFocusController syncs focus/blur/visibilitychange and wraps desktopWindow.requestFocusState", async () => {
  const winTarget = new FakeEventTarget();
  const docTarget = new FakeEventTarget();
  let focused = true;
  let visibilityState: DocumentVisibilityState = "visible";
  const emitted: Record<string, unknown>[] = [];
  let hostRequestCalls = 0;
  let zoomCalls = 0;

  const controller = createBrowserWindowFocusController({
    win: {
      addEventListener: (t, l) => winTarget.addEventListener(t, l),
      removeEventListener: (t, l) => winTarget.removeEventListener(t, l),
    },
    doc: {
      get visibilityState() {
        return visibilityState;
      },
      hasFocus: () => focused,
      addEventListener: (t, l) => docTarget.addEventListener(t, l),
      removeEventListener: (t, l) => docTarget.removeEventListener(t, l),
    },
    emitViewMessage: (msg) => emitted.push(msg),
    now: () => 123456,
  });

  const cleanup = controller.installListeners();
  const wrapped = controller.wrapDesktopWindowService({
    requestFocusState() {
      hostRequestCalls += 1;
    },
    setZoom() {
      zoomCalls += 1;
    },
  }) as {
    requestFocusState(): Promise<void> & { [Symbol.dispose](): void };
    setZoom(): void;
  };

  // Initial focus request forces emit and stays local (does not hit host stub).
  const req1 = wrapped.requestFocusState();
  assert.equal(typeof req1[Symbol.dispose], "function");
  await req1;
  assert.equal(hostRequestCalls, 0);
  assert.deepEqual(emitted, [
    {
      type: "electron-window-focus-changed",
      isFocused: true,
      isVisible: true,
    },
  ]);

  // Repeated focus event with unchanged state is deduplicated.
  winTarget.dispatch("focus");
  assert.equal(emitted.length, 1);

  // Blur emits unfocused with occurredAtMs.
  focused = false;
  winTarget.dispatch("blur");
  assert.deepEqual(emitted[1], {
    type: "electron-window-focus-changed",
    isFocused: false,
    isVisible: true,
    occurredAtMs: 123456,
  });

  // Visibility hidden emits isVisible: false.
  visibilityState = "hidden";
  docTarget.dispatch("visibilitychange");
  assert.deepEqual(emitted[2], {
    type: "electron-window-focus-changed",
    isFocused: false,
    isVisible: false,
    occurredAtMs: 123456,
  });

  // Explicit requestFocusState while unfocused forces re-emit with browser state.
  await wrapped.requestFocusState();
  assert.equal(emitted.length, 4);
  assert.equal(emitted[3]?.isFocused, false);
  assert.equal(emitted[3]?.isVisible, false);

  // Other desktopWindow methods still pass through.
  wrapped.setZoom();
  assert.equal(zoomCalls, 1);

  cleanup();
});

test("wrapNotificationsService shows, clicks to navigate, deduplicates, and hides notifications", async () => {
  const env = createFakeNotificationEnv("granted");
  const emitted: Record<string, unknown>[] = [];
  let windowFocusCalls = 0;
  let hostShowCalls = 0;
  let registerVisibleCalls = 0;

  const notifications = wrapNotificationsService(
    {
      show() {
        hostShowCalls += 1;
      },
      registerVisibleConversation() {
        registerVisibleCalls += 1;
        return { [Symbol.dispose]() {} };
      },
    },
    {
      NotificationCtor: env.NotificationCtor,
      emitViewMessage: (msg) => emitted.push(msg),
      getIsFocused: () => false,
      isSecureContext: true,
      win: {
        focus() {
          windowFocusCalls += 1;
        },
      },
    },
  ) as {
    show(
      payload: Record<string, unknown>,
      onAction?: (action: { id: string | null; type: "open"; reply: string | null }) => unknown,
      onShown?: (appFocused: boolean) => void,
      onNotShown?: (reason: string) => void,
    ): Promise<void> & { [Symbol.dispose](): void };
    hide(filter: Record<string, unknown>): Promise<void> & { [Symbol.dispose](): void };
    registerVisibleConversation(): unknown;
  };

  let shownFocused: boolean | undefined;
  let notShownReason: string | undefined;

  const showResult = notifications.show(
    {
      id: "turn-1",
      deduplicate: true,
      kind: "turn-complete",
      title: "Fix bug",
      body: "All tests pass",
      hostId: "local",
      conversationId: "conv-1",
      navigationPath: "/local/conv-1",
    },
    (action) => {
      assert.deepEqual(action, { id: null, type: "open", reply: null });
      return { path: "/local/conv-1", state: { fromNotification: true } };
    },
    (appFocused) => {
      shownFocused = appFocused;
    },
    (reason) => {
      notShownReason = reason;
    },
  );
  assert.equal(typeof showResult[Symbol.dispose], "function");
  await showResult;

  assert.equal(hostShowCalls, 0);
  assert.equal(shownFocused, false);
  assert.equal(notShownReason, undefined);
  assert.equal(env.created.length, 1);
  assert.equal(env.created[0]?.title, "Fix bug");
  assert.equal(env.created[0]?.options?.body, "All tests pass");
  assert.equal(env.created[0]?.options?.tag, "turn-1");

  // Duplicate deduplicated id is suppressed.
  await notifications.show(
    { id: "turn-1", deduplicate: true, title: "Fix bug" },
    undefined,
    undefined,
    (reason) => {
      notShownReason = reason;
    },
  );
  assert.equal(notShownReason, "duplicate");
  assert.equal(env.created.length, 1);

  // Clicking focuses window, closes notification, and navigates to route.
  env.created[0]?.onclick?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(windowFocusCalls, 1);
  assert.equal(env.created[0]?.closed, true);
  assert.deepEqual(emitted, [
    {
      type: "navigate-to-route",
      path: "/local/conv-1",
      state: { fromNotification: true },
      notificationThread: { hostId: "local", conversationId: "conv-1" },
    },
  ]);

  // Hide by notificationId closes matching approval notification.
  await notifications.show({
    id: "approval-local-req-1",
    kind: "permission",
    title: "Command approval",
    body: "Run npm test",
    conversationId: "conv-2",
    navigationPath: "/local/conv-2",
  });
  assert.equal(env.created[1]?.closed, false);
  const hideRes = notifications.hide({ notificationId: "approval-local-req-1" });
  assert.equal(typeof hideRes[Symbol.dispose], "function");
  await hideRes;
  assert.equal(env.created[1]?.closed, true);

  // Hide by conversationId + messageCreatedAtOrBefore only dismisses older/equal messages.
  await notifications.show({
    id: "msg-old",
    title: "Older",
    conversationId: "room-1",
    messageCreatedAt: "2026-12-18T10:00:00.000Z",
    navigationPath: "/room/1",
  });
  await notifications.show({
    id: "msg-new",
    title: "Newer",
    conversationId: "room-1",
    messageCreatedAt: "2026-12-18T11:00:00.000Z",
    navigationPath: "/room/1",
  });
  await notifications.hide({
    conversationId: "room-1",
    messageCreatedAtOrBefore: "2026-12-18T10:30:00.000Z",
  });
  assert.equal(env.created[2]?.closed, true);
  assert.equal(env.created[3]?.closed, false);

  // Hide by navigationPath strips search query when entry has no query string.
  await notifications.hide({ navigationPath: "/room/1?tab=messages" });
  assert.equal(env.created[3]?.closed, true);

  // Non-overridden methods pass through.
  notifications.registerVisibleConversation();
  assert.equal(registerVisibleCalls, 1);
});

test("wrapNotificationsService skips navigation when onAction returns undefined and reports disabled permission", async () => {
  const env = createFakeNotificationEnv("default");
  const emitted: Record<string, unknown>[] = [];
  let reasonSeen: string | undefined;

  const notifications = wrapNotificationsService(null, {
    NotificationCtor: env.NotificationCtor,
    emitViewMessage: (msg) => emitted.push(msg),
    getIsFocused: () => true,
    isSecureContext: true,
  }) as {
    show(
      payload: Record<string, unknown>,
      onAction?: () => unknown,
      onShown?: () => void,
      onNotShown?: (reason: string) => void,
    ): Promise<void>;
  };

  await notifications.show(
    { id: "n1", title: "Blocked" },
    undefined,
    undefined,
    (reason) => {
      reasonSeen = reason;
    },
  );
  assert.equal(reasonSeen, "disabled");
  assert.equal(env.created.length, 0);

  env.setPermission("granted");
  await notifications.show(
    { id: "n2", title: "Account switched", navigationPath: "/local/old" },
    () => undefined,
  );
  env.created[0]?.onclick?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(emitted.length, 0);
});

test("wrapSystemPermissionsService bridges Notification.permission and requestPermission even when host service is null", async () => {
  const env = createFakeNotificationEnv("default");
  assert.equal(
    isBrowserNotificationSupported({
      NotificationCtor: env.NotificationCtor,
      isSecureContext: true,
    }),
    true,
  );
  assert.equal(
    isBrowserNotificationSupported({
      NotificationCtor: env.NotificationCtor,
      isSecureContext: false,
    }),
    false,
  );

  const perms = wrapSystemPermissionsService(null, {
    NotificationCtor: env.NotificationCtor,
    isSecureContext: true,
  }) as {
    getNotificationPermissionStatus(correlationId?: string): Promise<string | null>;
    openNotificationSettings(correlationId?: string): Promise<string | undefined>;
    requestMicrophoneAccess(): Promise<{ statusAfter: string }>;
    openMicrophoneSettings(): Promise<void>;
  };

  assert.equal(await perms.getNotificationPermissionStatus(), "not-determined");

  // Clicking Enable triggers Notification.requestPermission() and reports os-prompt-granted.
  env.setNextPermissionResult("granted");
  assert.equal(
    await perms.openNotificationSettings("corr-1"),
    "os-prompt-granted",
  );
  assert.equal(env.requestPermissionCalls, 1);
  assert.equal(await perms.getNotificationPermissionStatus(), "enabled");

  // When denied, openNotificationSettings tracks correlationId so returning to tab can observe enabled.
  env.setPermission("denied");
  assert.equal(await perms.getNotificationPermissionStatus(), "disabled");
  assert.equal(
    await perms.openNotificationSettings("corr-2"),
    "settings-opened",
  );
  assert.equal(await perms.getNotificationPermissionStatus("other"), null);
  env.setPermission("granted");
  assert.equal(await perms.getNotificationPermissionStatus("corr-2"), "enabled");

  // Safe Linux fallbacks exist when host systemPermissions is null.
  assert.equal((await perms.requestMicrophoneAccess()).statusAfter, "unknown");
  await perms.openMicrophoneSettings();
});
