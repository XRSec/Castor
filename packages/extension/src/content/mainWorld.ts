import {
  CASTOR_ALLOW_UNLOAD_EVENT,
  CASTOR_ARM_CLIPBOARD_EVENT,
  CASTOR_CLIPBOARD_CAPTURED_EVENT,
  CASTOR_NETWORK_EVENT,
  type ArmClipboardDetail,
  type ClipboardCapturedDetail,
  type StreamNetworkEventDetail,
  type StreamNetworkPhase,
} from "../shared/messages.js";

interface ArmedClipboardState {
  token: string;
  expiresAt: number;
}

interface XhrTrackingMeta {
  url: string;
  isStreamGenerate: boolean;
  ttfbEmitted: boolean;
  terminalEmitted: boolean;
}

declare global {
  interface Window {
    __castorClipboardHookInstalled?: boolean;
    __castorVisibilitySpoofInstalled?: boolean;
    __castorNetworkTapInstalled?: boolean;
    __castorUnloadHookInstalled?: boolean;
  }
}

function emitNetworkEvent(
  transport: "fetch" | "xhr",
  phase: StreamNetworkPhase,
  url: string,
  extra?: { status?: number; error?: string },
): void {
  try {
    const detail: StreamNetworkEventDetail = {
      transport,
      phase,
      url,
      ...(extra?.status !== undefined ? { status: extra.status } : {}),
      ...(extra?.error !== undefined ? { error: extra.error } : {}),
      timestamp: Date.now(),
    };
    window.dispatchEvent(
      new CustomEvent<StreamNetworkEventDetail>(CASTOR_NETWORK_EVENT, {
        detail,
      }),
    );
  } catch {
    // Never interfere with host page execution.
  }
}

function extractFetchUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") {
    return input;
  }
  if (typeof URL !== "undefined" && input instanceof URL) {
    return input.href;
  }
  if (typeof Request !== "undefined" && input instanceof Request) {
    return input.url;
  }
  try {
    return String((input as { url?: unknown })?.url ?? input);
  } catch {
    return "";
  }
}

// 1. Visibility Spoofing & Anti-Throttling (document_start)
(() => {
  if (window.__castorVisibilitySpoofInstalled) {
    return;
  }
  window.__castorVisibilitySpoofInstalled = true;

  const defineVisibleGetters = (target: object): void => {
    const props: Array<[string, () => unknown]> = [
      ["visibilityState", () => "visible"],
      ["hidden", () => false],
      ["webkitVisibilityState", () => "visible"],
      ["webkitHidden", () => false],
    ];
    for (const [key, getter] of props) {
      try {
        Object.defineProperty(target, key, {
          get: getter,
          configurable: true,
          enumerable: true,
        });
      } catch {
        // Ignore if non-configurable in this environment.
      }
    }
  };

  if (typeof Document !== "undefined" && Document.prototype) {
    defineVisibleGetters(Document.prototype);
  }
  if (typeof document !== "undefined") {
    defineVisibleGetters(document);
  }

  const suppressVisibilityChange = (event: Event): void => {
    event.stopImmediatePropagation();
    event.stopPropagation();
  };

  window.addEventListener("visibilitychange", suppressVisibilityChange, true);
  window.addEventListener(
    "webkitvisibilitychange",
    suppressVisibilityChange,
    true,
  );
  if (typeof document !== "undefined") {
    document.addEventListener(
      "visibilitychange",
      suppressVisibilityChange,
      true,
    );
    document.addEventListener(
      "webkitvisibilitychange",
      suppressVisibilityChange,
      true,
    );
  }
})();

// 2. Read-only Network Bypass Tap for StreamGenerate (fetch + XMLHttpRequest)
(() => {
  if (window.__castorNetworkTapInstalled) {
    return;
  }
  window.__castorNetworkTapInstalled = true;

  // Read-only window.fetch hook: never mutates input, init, headers, or body.
  const originalFetch = window.fetch;
  if (typeof originalFetch === "function") {
    const wrappedFetch = function (
      this: unknown,
      input: RequestInfo | URL,
      _init?: RequestInit,
    ): Promise<Response> {
      const url = extractFetchUrl(input);
      const isStreamGenerate = url.includes("StreamGenerate");

      if (isStreamGenerate) {
        emitNetworkEvent("fetch", "request_start", url);
      }

      const fetchPromise = Reflect.apply(
        originalFetch,
        this === undefined ? window : this,
        arguments,
      ) as Promise<Response>;

      if (!isStreamGenerate) {
        return fetchPromise;
      }

      return fetchPromise.then(
        (response) => {
          try {
            if (response.ok) {
              emitNetworkEvent("fetch", "ttfb_200", url, {
                status: response.status,
              });
            } else {
              emitNetworkEvent("fetch", "stream_error", url, {
                status: response.status,
                error: `HTTP ${response.status}`,
              });
            }

            try {
              const clone = response.clone();
              const body = clone.body;
              if (body) {
                const reader = body.getReader();
                void (async () => {
                  try {
                    while (true) {
                      const { done } = await reader.read();
                      if (done) {
                        emitNetworkEvent("fetch", "stream_eof", url, {
                          status: response.status,
                        });
                        break;
                      }
                    }
                  } catch (err) {
                    emitNetworkEvent("fetch", "stream_error", url, {
                      status: response.status,
                      error: err instanceof Error ? err.message : String(err),
                    });
                  }
                })();
              } else if (response.ok) {
                emitNetworkEvent("fetch", "stream_eof", url, {
                  status: response.status,
                });
              }
            } catch {
              // response.clone() failed; do not delay or alter response.
            }
          } catch {
            // Never interfere with returning the original Response.
          }
          return response;
        },
        (err) => {
          emitNetworkEvent("fetch", "stream_error", url, {
            error: err instanceof Error ? err.message : String(err),
          });
          throw err;
        },
      );
    };

    try {
      Object.defineProperty(window, "fetch", {
        value: wrappedFetch,
        writable: true,
        configurable: true,
        enumerable: true,
      });
    } catch {
      try {
        window.fetch = wrappedFetch;
      } catch {
        // Ignore if fetch is read-only.
      }
    }
  }

  // Read-only XMLHttpRequest prototype hook (open + send via WeakMap)
  if (typeof XMLHttpRequest !== "undefined" && XMLHttpRequest.prototype) {
    const xhrMetaMap = new WeakMap<XMLHttpRequest, XhrTrackingMeta>();
    const xhrListenersAttached = new WeakSet<XMLHttpRequest>();

    const attachXhrListeners = (xhr: XMLHttpRequest): void => {
      if (xhrListenersAttached.has(xhr)) {
        return;
      }
      xhrListenersAttached.add(xhr);

      const handleProgressOrHeaders = (): void => {
        const meta = xhrMetaMap.get(xhr);
        if (!meta || !meta.isStreamGenerate) {
          return;
        }
        try {
          if (xhr.readyState >= XMLHttpRequest.HEADERS_RECEIVED) {
            if (
              !meta.ttfbEmitted &&
              xhr.status >= 200 &&
              xhr.status < 300
            ) {
              meta.ttfbEmitted = true;
              emitNetworkEvent("xhr", "ttfb_200", meta.url, {
                status: xhr.status,
              });
            } else if (
              xhr.readyState === XMLHttpRequest.DONE &&
              xhr.status >= 400 &&
              !meta.terminalEmitted
            ) {
              meta.terminalEmitted = true;
              emitNetworkEvent("xhr", "stream_error", meta.url, {
                status: xhr.status,
                error: `HTTP ${xhr.status}`,
              });
            }
          }
        } catch {
          // Ignore XHR status access errors.
        }
      };

      xhr.addEventListener("readystatechange", handleProgressOrHeaders);
      xhr.addEventListener("progress", handleProgressOrHeaders);

      xhr.addEventListener("load", () => {
        const meta = xhrMetaMap.get(xhr);
        if (!meta || !meta.isStreamGenerate || meta.terminalEmitted) {
          return;
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          if (!meta.ttfbEmitted) {
            meta.ttfbEmitted = true;
            emitNetworkEvent("xhr", "ttfb_200", meta.url, {
              status: xhr.status,
            });
          }
          meta.terminalEmitted = true;
          emitNetworkEvent("xhr", "stream_eof", meta.url, {
            status: xhr.status,
          });
        } else {
          meta.terminalEmitted = true;
          emitNetworkEvent("xhr", "stream_error", meta.url, {
            ...(xhr.status > 0 ? { status: xhr.status } : {}),
            error: xhr.status > 0 ? `HTTP ${xhr.status}` : "XHR load error",
          });
        }
      });

      xhr.addEventListener("error", () => {
        const meta = xhrMetaMap.get(xhr);
        if (!meta || !meta.isStreamGenerate || meta.terminalEmitted) {
          return;
        }
        meta.terminalEmitted = true;
        emitNetworkEvent("xhr", "stream_error", meta.url, {
          ...(xhr.status > 0 ? { status: xhr.status } : {}),
          error: "XHR network error",
        });
      });

      xhr.addEventListener("abort", () => {
        const meta = xhrMetaMap.get(xhr);
        if (!meta || !meta.isStreamGenerate || meta.terminalEmitted) {
          return;
        }
        meta.terminalEmitted = true;
        emitNetworkEvent("xhr", "stream_error", meta.url, {
          ...(xhr.status > 0 ? { status: xhr.status } : {}),
          error: "XHR aborted",
        });
      });

      xhr.addEventListener("timeout", () => {
        const meta = xhrMetaMap.get(xhr);
        if (!meta || !meta.isStreamGenerate || meta.terminalEmitted) {
          return;
        }
        meta.terminalEmitted = true;
        emitNetworkEvent("xhr", "stream_error", meta.url, {
          ...(xhr.status > 0 ? { status: xhr.status } : {}),
          error: "XHR timeout",
        });
      });
    };

    const originalOpen = XMLHttpRequest.prototype.open;
    const originalSend = XMLHttpRequest.prototype.send;

    const wrappedOpen = function (
      this: XMLHttpRequest,
      _method: string,
      url: string | URL,
    ): void {
      try {
        const urlStr = typeof url === "string" ? url : String(url);
        xhrMetaMap.set(this, {
          url: urlStr,
          isStreamGenerate: urlStr.includes("StreamGenerate"),
          ttfbEmitted: false,
          terminalEmitted: false,
        });
      } catch {
        // Ignore URL parsing errors.
      }
      Reflect.apply(originalOpen, this, arguments);
    };

    const wrappedSend = function (this: XMLHttpRequest): void {
      const meta = xhrMetaMap.get(this);
      if (meta?.isStreamGenerate) {
        meta.ttfbEmitted = false;
        meta.terminalEmitted = false;
        attachXhrListeners(this);
        emitNetworkEvent("xhr", "request_start", meta.url);
      }
      Reflect.apply(originalSend, this, arguments);
    };

    try {
      Object.defineProperty(XMLHttpRequest.prototype, "open", {
        value: wrappedOpen,
        writable: true,
        configurable: true,
        enumerable: true,
      });
      Object.defineProperty(XMLHttpRequest.prototype, "send", {
        value: wrappedSend,
        writable: true,
        configurable: true,
        enumerable: true,
      });
    } catch {
      try {
        XMLHttpRequest.prototype.open =
          wrappedOpen as typeof XMLHttpRequest.prototype.open;
        XMLHttpRequest.prototype.send =
          wrappedSend as typeof XMLHttpRequest.prototype.send;
      } catch {
        // Ignore if XHR prototype is locked.
      }
    }
  }
})();

// 3. Clipboard Intercept for Native Markdown Extraction
(() => {
  if (window.__castorClipboardHookInstalled) {
    return;
  }
  window.__castorClipboardHookInstalled = true;

  let armed: ArmedClipboardState | null = null;

  window.addEventListener(CASTOR_ARM_CLIPBOARD_EVENT, (event: Event) => {
    const customEvent = event as CustomEvent<ArmClipboardDetail | undefined>;
    const token = customEvent.detail?.token;
    if (typeof token !== "string" || token.length === 0) {
      return;
    }
    const ttlMs =
      typeof customEvent.detail?.ttlMs === "number" &&
      customEvent.detail.ttlMs > 0
        ? customEvent.detail.ttlMs
        : 1500;
    armed = {
      token,
      expiresAt: Date.now() + ttlMs,
    };
  });

  function tryInterceptWriteText(text: string): boolean {
    if (!armed) {
      return false;
    }
    const current = armed;
    armed = null;
    if (Date.now() > current.expiresAt) {
      return false;
    }

    const detail: ClipboardCapturedDetail = {
      token: current.token,
      text: String(text),
    };
    window.dispatchEvent(
      new CustomEvent<ClipboardCapturedDetail>(
        CASTOR_CLIPBOARD_CAPTURED_EVENT,
        { detail },
      ),
    );
    return true;
  }

  function wrapWriteText(
    original: (data: string) => Promise<void>,
  ): (data: string) => Promise<void> {
    return function wrappedWriteText(
      this: unknown,
      data: string,
    ): Promise<void> {
      if (tryInterceptWriteText(data)) {
        return Promise.resolve();
      }
      return original.call(this, data);
    };
  }

  let protoPatched = false;
  if (
    typeof Clipboard !== "undefined" &&
    Clipboard.prototype &&
    typeof Clipboard.prototype.writeText === "function"
  ) {
    const originalProtoWriteText = Clipboard.prototype.writeText;
    const wrappedProtoWriteText = wrapWriteText(originalProtoWriteText);
    try {
      Object.defineProperty(Clipboard.prototype, "writeText", {
        value: wrappedProtoWriteText,
        writable: true,
        configurable: true,
        enumerable: true,
      });
      protoPatched = true;
    } catch {
      try {
        Clipboard.prototype.writeText = wrappedProtoWriteText;
        protoPatched = true;
      } catch {
        protoPatched = false;
      }
    }
  }

  const clipboard = navigator.clipboard;
  if (clipboard && typeof clipboard.writeText === "function") {
    const ownDesc = Object.getOwnPropertyDescriptor(clipboard, "writeText");
    if (!protoPatched || ownDesc !== undefined) {
      const originalInstanceWriteText = clipboard.writeText.bind(clipboard);
      const wrappedInstanceWriteText = wrapWriteText(originalInstanceWriteText);
      try {
        Object.defineProperty(clipboard, "writeText", {
          value: wrappedInstanceWriteText,
          writable: true,
          configurable: true,
          enumerable: true,
        });
      } catch {
        try {
          (
            clipboard as { writeText: (data: string) => Promise<void> }
          ).writeText = wrappedInstanceWriteText;
        } catch {
          // Best-effort fallback; if read-only, extractor falls back to DOM text.
        }
      }
    }
  }
})();

// 4. Silent Unload / Close Bypass (armed only for Castor-initiated close/reload)
(() => {
  if (window.__castorUnloadHookInstalled) {
    return;
  }
  window.__castorUnloadHookInstalled = true;

  let allowUnloadUntil = 0;

  window.addEventListener(CASTOR_ALLOW_UNLOAD_EVENT, () => {
    allowUnloadUntil = Date.now() + 15_000;
    try {
      window.onbeforeunload = null;
    } catch {
      // Ignore read-only onbeforeunload.
    }
  });

  window.addEventListener(
    "beforeunload",
    (event: BeforeUnloadEvent) => {
      if (Date.now() > allowUnloadUntil) {
        return;
      }
      try {
        window.onbeforeunload = null;
      } catch {
        // Ignore read-only onbeforeunload.
      }
      event.stopImmediatePropagation();
      event.stopPropagation();
    },
    true,
  );
})();
