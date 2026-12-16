/**
 * Purpose: Pure formatting and Shadow DOM banner builder for A-11 RiskGuard cooldown visibility.
 * Context: Rendered at the top of CastorQueueUi when the background risk circuit breaker is open or half-open.
 * Exports/Usage: Exports cooldown/visibility helpers and `buildRiskGuardBanner(snapshot, now?)`.
 * Prerequisites: Requires `@castor/shared` RiskGuardSnapshot types and DOM `document.createElement` when building nodes.
 */
import type { RiskGuardReason, RiskGuardSnapshot } from "@castor/shared";

const REASON_LABELS: Record<RiskGuardReason, string> = {
  http_429: "429 限流",
  auth_redirect: "登录跳转",
  captcha_sorry: "人机验证",
  region_unavailable: "地区不可用",
  policy_redirect: "政策跳转",
};

export interface RiskGuardBannerText {
  title: string;
  subtitle: string;
  detailTitle: string;
}

export function formatCooldownDuration(remainingMs: number): string {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
    return "0秒";
  }
  const totalSec = Math.ceil(remainingMs / 1000);
  if (totalSec < 60) {
    return `${totalSec}秒`;
  }
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs > 0 ? `${mins}分${secs}秒` : `${mins}分`;
}

export function computeRiskGuardRemainingMs(
  snapshot: RiskGuardSnapshot,
  now = Date.now(),
): number {
  if (typeof snapshot.cooldownUntil === "number" && Number.isFinite(snapshot.cooldownUntil)) {
    return Math.max(0, Math.round(snapshot.cooldownUntil - now));
  }
  if (typeof snapshot.remainingMs === "number" && Number.isFinite(snapshot.remainingMs)) {
    return Math.max(0, Math.round(snapshot.remainingMs));
  }
  return 0;
}

export function isRiskGuardBannerVisible(
  snapshot: RiskGuardSnapshot | null | undefined,
): boolean {
  return snapshot?.state === "open" || snapshot?.state === "half_open";
}

function getReasonLabel(reason: RiskGuardReason | undefined): string {
  return (reason && REASON_LABELS[reason]) || "风控拦截";
}

function buildDetailTitle(
  snapshot: RiskGuardSnapshot,
  reasonLabel: string,
): string {
  const lines = [
    `状态: ${snapshot.state} (${reasonLabel})`,
    `连续触发次数: ${snapshot.consecutiveTrips}`,
  ];
  if (snapshot.triggerStatus !== undefined) {
    lines.push(`触发状态码: HTTP ${snapshot.triggerStatus}`);
  }
  if (snapshot.triggerUrl) {
    lines.push(`触发地址: ${snapshot.triggerUrl}`);
  }
  if (snapshot.detail) {
    lines.push(`详情: ${snapshot.detail}`);
  }
  if (snapshot.queuedBackgroundTasks && snapshot.queuedBackgroundTasks > 0) {
    lines.push(`等待中的后台任务: ${snapshot.queuedBackgroundTasks}`);
  }
  return lines.join("\n");
}

export function formatRiskGuardBannerText(
  snapshot: RiskGuardSnapshot,
  now = Date.now(),
): RiskGuardBannerText {
  const reasonLabel = getReasonLabel(snapshot.reason);
  const queued = snapshot.queuedBackgroundTasks ?? 0;
  const detailTitle = buildDetailTitle(snapshot, reasonLabel);

  if (snapshot.state === "half_open") {
    return {
      title: `风控恢复探测（${reasonLabel}）`,
      subtitle:
        queued > 0
          ? `等待健康响应 · 排队 ${queued} 项`
          : "等待健康响应恢复，前台操作不受影响",
      detailTitle,
    };
  }

  const remainingMs = computeRiskGuardRemainingMs(snapshot, now);
  const cooldownPart =
    remainingMs > 0
      ? `冷却剩余 ${formatCooldownDuration(remainingMs)}`
      : "冷却即将结束，等待探测";
  return {
    title: `后台调度已暂停（${reasonLabel}）`,
    subtitle:
      queued > 0 ? `${cooldownPart} · 排队 ${queued} 项` : cooldownPart,
    detailTitle,
  };
}

export function buildRiskGuardBanner(
  snapshot: RiskGuardSnapshot,
  now = Date.now(),
): HTMLDivElement {
  const banner = document.createElement("div");
  banner.className =
    snapshot.state === "half_open" ? "risk-banner half-open" : "risk-banner";
  banner.setAttribute("role", "status");
  banner.setAttribute("data-state", snapshot.state);

  const text = formatRiskGuardBannerText(snapshot, now);
  banner.title = text.detailTitle;

  const dot = document.createElement("span");
  dot.className = "risk-dot";

  const textEl = document.createElement("span");
  textEl.className = "risk-text";
  textEl.textContent = `${text.title} · ${text.subtitle}`;

  banner.append(dot, textEl);
  return banner;
}
