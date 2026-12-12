import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_WS_HOST, DEFAULT_WS_PORT } from "@castor/shared";

export interface CastorServerConfig {
  wsHost: string;
  wsPort: number;
  policyPath: string;
  historyPath: string;
  queuePath: string;
  snapshotPath: string;
  defaultAccountIndex?: number;
  httpEnabled: boolean;
  httpPort: number;
  defaultWaitTimeoutSec: number;
  serverVersion: string;
  attachmentAllowedRoots?: string[];
  openaiApiKey?: string;
}

const DEFAULT_HTTP_PORT = 18961;
const DEFAULT_WAIT_TIMEOUT_SEC = 90;
const SERVER_VERSION = "0.1.0";

function parseOptionalInt(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function resolveDefaultPolicyPath(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRootCandidate = path.resolve(thisDir, "../../../policy.json");
  if (fs.existsSync(repoRootCandidate)) {
    return repoRootCandidate;
  }
  const cwdCandidate = path.resolve(process.cwd(), "policy.json");
  if (fs.existsSync(cwdCandidate)) {
    return cwdCandidate;
  }
  return repoRootCandidate;
}

export interface LoadConfigOptions {
  argv?: string[];
  overrides?: Partial<CastorServerConfig>;
}

export function loadConfig(options: LoadConfigOptions = {}): CastorServerConfig {
  const argv = options.argv ?? [];

  let cliHost: string | undefined;
  let cliPort: number | undefined;
  let cliPolicy: string | undefined;
  let cliHistory: string | undefined;
  let cliQueue: string | undefined;
  let cliSnapshot: string | undefined;
  let cliAccount: number | undefined;
  let cliHttp = false;
  let cliHttpPort: number | undefined;
  let cliOpenaiApiKey: string | undefined;
  const cliAttachmentRoots: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--host" && argv[i + 1]) {
      cliHost = argv[++i];
    } else if (arg === "--port" && argv[i + 1]) {
      cliPort = parseOptionalInt(argv[++i]);
    } else if (arg === "--policy" && argv[i + 1]) {
      cliPolicy = path.resolve(argv[++i]!);
    } else if (arg === "--history" && argv[i + 1]) {
      cliHistory = path.resolve(argv[++i]!);
    } else if (arg === "--queue-path" && argv[i + 1]) {
      cliQueue = path.resolve(argv[++i]!);
    } else if (arg === "--snapshot-path" && argv[i + 1]) {
      cliSnapshot = path.resolve(argv[++i]!);
    } else if (arg === "--account" && argv[i + 1]) {
      cliAccount = parseOptionalInt(argv[++i]);
    } else if (arg === "--http") {
      cliHttp = true;
    } else if (arg === "--http-port" && argv[i + 1]) {
      cliHttp = true;
      cliHttpPort = parseOptionalInt(argv[++i]);
    } else if (arg === "--attachment-root" && argv[i + 1]) {
      const rawRoot = argv[++i]!.trim();
      if (rawRoot.length > 0) {
        cliAttachmentRoots.push(path.resolve(rawRoot));
      }
    } else if (arg === "--openai-api-key" && argv[i + 1] !== undefined) {
      cliOpenaiApiKey = argv[++i];
    }
  }

  const envPort = parseOptionalInt(process.env.CASTOR_WS_PORT);
  const envHttpPort = parseOptionalInt(process.env.CASTOR_HTTP_PORT);
  const envAccount = parseOptionalInt(process.env.CASTOR_ACCOUNT_INDEX);
  const envPolicy = process.env.CASTOR_POLICY_PATH
    ? path.resolve(process.env.CASTOR_POLICY_PATH)
    : undefined;
  const envHistory = process.env.CASTOR_HISTORY_PATH
    ? path.resolve(process.env.CASTOR_HISTORY_PATH)
    : undefined;
  const envQueue = process.env.CASTOR_QUEUE_PATH
    ? path.resolve(process.env.CASTOR_QUEUE_PATH)
    : undefined;
  const envSnapshot = process.env.CASTOR_SNAPSHOT_PATH
    ? path.resolve(process.env.CASTOR_SNAPSHOT_PATH)
    : undefined;
  const envAttachmentRoots = process.env.CASTOR_ATTACHMENT_ROOTS
    ? process.env.CASTOR_ATTACHMENT_ROOTS.split(path.delimiter)
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
        .map((s) => path.resolve(s))
    : undefined;

  const wsHost =
    options.overrides?.wsHost ??
    cliHost ??
    process.env.CASTOR_WS_HOST ??
    DEFAULT_WS_HOST;

  const wsPort =
    options.overrides?.wsPort ?? cliPort ?? envPort ?? DEFAULT_WS_PORT;

  const policyPath =
    options.overrides?.policyPath ??
    cliPolicy ??
    envPolicy ??
    resolveDefaultPolicyPath();

  const historyPath =
    options.overrides?.historyPath ??
    cliHistory ??
    envHistory ??
    path.resolve(path.dirname(policyPath), ".castor-chats.json");

  const queuePath =
    options.overrides?.queuePath ??
    cliQueue ??
    envQueue ??
    path.resolve(path.dirname(policyPath), ".castor-queues.json");

  const snapshotPath =
    options.overrides?.snapshotPath ??
    cliSnapshot ??
    envSnapshot ??
    path.resolve(path.dirname(policyPath), ".castor-snapshots.json");

  const defaultAccountIndex =
    options.overrides?.defaultAccountIndex ?? cliAccount ?? envAccount;

  const httpPort =
    options.overrides?.httpPort ??
    cliHttpPort ??
    envHttpPort ??
    DEFAULT_HTTP_PORT;

  const httpEnabled =
    options.overrides?.httpEnabled ??
    (cliHttp || envHttpPort !== undefined);

  const attachmentAllowedRoots =
    options.overrides?.attachmentAllowedRoots ??
    (cliAttachmentRoots.length > 0
      ? cliAttachmentRoots
      : envAttachmentRoots && envAttachmentRoots.length > 0
        ? envAttachmentRoots
        : undefined);

  const rawOpenaiApiKey =
    options.overrides?.openaiApiKey ??
    cliOpenaiApiKey ??
    process.env.CASTOR_OPENAI_API_KEY;
  const openaiApiKey =
    rawOpenaiApiKey !== undefined && rawOpenaiApiKey.trim().length > 0
      ? rawOpenaiApiKey.trim()
      : undefined;

  return {
    wsHost,
    wsPort,
    policyPath,
    historyPath,
    queuePath,
    snapshotPath,
    ...(defaultAccountIndex !== undefined && defaultAccountIndex >= 0
      ? { defaultAccountIndex }
      : {}),
    httpEnabled,
    httpPort,
    defaultWaitTimeoutSec:
      options.overrides?.defaultWaitTimeoutSec ?? DEFAULT_WAIT_TIMEOUT_SEC,
    serverVersion: options.overrides?.serverVersion ?? SERVER_VERSION,
    ...(attachmentAllowedRoots !== undefined
      ? { attachmentAllowedRoots }
      : {}),
    ...(openaiApiKey !== undefined ? { openaiApiKey } : {}),
  };
}
