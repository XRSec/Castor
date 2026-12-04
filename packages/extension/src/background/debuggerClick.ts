export async function performTrustedClick(
  tabId: number,
  x: number,
  y: number,
): Promise<{ ok: boolean; error?: string }> {
  const target: chrome.debugger.Debuggee = { tabId };

  try {
    await chrome.debugger.attach(target, "1.3");

    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x,
      y,
    });
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      clickCount: 1,
    });
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      clickCount: 1,
    });

    return { ok: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  } finally {
    await chrome.debugger.detach(target).catch(() => {});
  }
}
