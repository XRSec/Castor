import {
  buildGeminiDevmodeUrl,
  parseGeminiUrl,
  type TurnSnapshot,
} from "@castor/shared";

export interface CastorDevModeUiOptions {
  getSnapshot: () => TurnSnapshot;
  isBusy: () => boolean;
}

const TOGGLE_ID = "castor-devmode-toggle";
const UI_FONT_FAMILY =
  'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';

export class CastorDevModeUi {
  private readonly options: CastorDevModeUiOptions;

  private mounted = false;
  private toggleButton: HTMLButtonElement | null = null;

  constructor(options: CastorDevModeUiOptions) {
    this.options = options;
  }

  mount(): void {
    const parsed = parseGeminiUrl(window.location.href);
    if (!parsed.isGemini || parsed.route !== "app") {
      return;
    }
    this.ensureDomMounted();
    this.update();
  }

  update(snapshot?: TurnSnapshot): void {
    const parsed = parseGeminiUrl(window.location.href);
    const isAppRoute = parsed.isGemini && parsed.route === "app";

    if (!isAppRoute) {
      if (this.toggleButton) {
        this.toggleButton.style.display = "none";
      }
      return;
    }

    if (!this.mounted || !this.toggleButton?.isConnected) {
      this.ensureDomMounted();
    }

    if (!this.toggleButton) {
      return;
    }

    const currentSnapshot = snapshot ?? this.options.getSnapshot();
    const chatId = this.resolveEffectiveChatId(parsed.chatId, currentSnapshot);
    const chatSuffix = chatId ? `/${chatId}` : "";
    const tooltip = `切换到英文 Developer Mode (/devmode${chatSuffix}?hl=en)`;

    this.toggleButton.style.display = "inline-flex";
    this.toggleButton.textContent = "</> DevMode";
    this.toggleButton.title = tooltip;
    this.toggleButton.setAttribute("aria-label", tooltip);
  }

  private ensureDomMounted(): void {
    const parent = document.body ?? document.documentElement;
    if (!parent) {
      return;
    }

    const staleToggle = document.getElementById(TOGGLE_ID);
    if (staleToggle && staleToggle !== this.toggleButton) {
      staleToggle.remove();
    }

    if (!this.toggleButton) {
      this.toggleButton = this.buildToggleButton();
    }
    if (!this.toggleButton.isConnected) {
      parent.appendChild(this.toggleButton);
    }

    this.mounted = true;
  }

  private buildToggleButton(): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = TOGGLE_ID;
    btn.textContent = "</> DevMode";
    Object.assign(btn.style, {
      position: "fixed",
      top: "12px",
      right: "172px",
      zIndex: "2147483000",
      display: "inline-flex",
      alignItems: "center",
      gap: "6px",
      height: "34px",
      padding: "0 12px",
      borderRadius: "9999px",
      border: "1px solid rgba(255, 255, 255, 0.16)",
      backgroundColor: "rgba(24, 24, 27, 0.92)",
      color: "#f4f4f5",
      fontSize: "12px",
      fontWeight: "600",
      fontFamily: UI_FONT_FAMILY,
      cursor: "pointer",
      boxShadow: "0 4px 16px rgba(0, 0, 0, 0.24)",
      backdropFilter: "blur(8px)",
      lineHeight: "1",
      whiteSpace: "nowrap",
    });

    btn.addEventListener("click", () => {
      const parsed = parseGeminiUrl(window.location.href);
      if (!parsed.isGemini || parsed.route !== "app") {
        return;
      }
      const snapshot = this.options.getSnapshot();
      const chatId = this.resolveEffectiveChatId(parsed.chatId, snapshot);
      const targetUrl = buildGeminiDevmodeUrl({
        chatId,
        accountIndex: parsed.accountIndex,
        hl: "en",
      });
      this.navigateOrOpen(targetUrl);
    });

    return btn;
  }

  private resolveEffectiveChatId(
    parsedChatId: string | undefined,
    snapshot: TurnSnapshot,
  ): string | undefined {
    if (parsedChatId && parsedChatId.length > 0) {
      return parsedChatId;
    }
    if (snapshot.chatId && snapshot.chatId !== "pending") {
      return snapshot.chatId;
    }
    return undefined;
  }

  private navigateOrOpen(url: string): void {
    if (!this.options.isBusy()) {
      window.location.href = url;
      return;
    }
    window.open(url, "_blank", "noopener");
  }
}
