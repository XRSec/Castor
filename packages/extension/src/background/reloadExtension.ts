import {
  EXTENSION_RELOAD_DELAY_MS,
  ExtReloadExtensionParamsSchema,
  type ExtReloadExtensionResult,
} from "@castor/shared";

export interface ExtensionReloadHandlerDeps {
  reloadFn: () => void;
  setTimeoutFn?: (callback: () => void, delayMs: number) => unknown;
}

/**
 * Create an RPC handler for `ext.reloadExtension` that validates parameters,
 * schedules the extension reload on a short timer, and immediately returns the
 * ACK payload so the Daemon WS client can flush its response before MV3 teardown.
 */
export function createExtensionReloadHandler(
  deps: ExtensionReloadHandlerDeps,
): (rawParams?: unknown) => ExtReloadExtensionResult {
  const setTimeoutFn =
    deps.setTimeoutFn ??
    ((callback: () => void, delayMs: number) =>
      globalThis.setTimeout(callback, delayMs));

  let reloadScheduled = false;
  let scheduledDelayMs = EXTENSION_RELOAD_DELAY_MS;

  return (rawParams?: unknown): ExtReloadExtensionResult => {
    const parsed = ExtReloadExtensionParamsSchema.parse(rawParams);
    const delayMs = parsed?.delayMs ?? EXTENSION_RELOAD_DELAY_MS;

    if (reloadScheduled) {
      return {
        reloading: true,
        delayMs: scheduledDelayMs,
      };
    }

    reloadScheduled = true;
    scheduledDelayMs = delayMs;
    setTimeoutFn(() => {
      deps.reloadFn();
    }, delayMs);

    return {
      reloading: true,
      delayMs,
    };
  };
}
