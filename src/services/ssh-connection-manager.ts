import { createRequire } from "node:module";
import type { Client, ClientChannel, Prompt, SFTPWrapper, Stats } from "ssh2";
import {
  SSHConfig,
  SshConnectionConfigMap,
  ServerStatus,
} from "../models/types.js";
import { resolveSftpPath } from "../utils/sftp-path.js";
import { findDefaultAgent } from "../utils/ssh-config-parser.js";
import { hostVerifier } from "../utils/host-key.js";
import { Logger } from "../utils/logger.js";
import { collectSystemStatus } from "../utils/status-collector.js";
import { ToolError } from "../utils/tool-error.js";
import { prepareSudo } from "../utils/sudo.js";
import { runMenu } from "../utils/shell-menu.js";
import { shellQuote } from "../utils/shell.js";
import {
  assertValidJobId,
  buildJobKillScript,
  buildJobListScript,
  buildJobStartScript,
  buildJobStatusScript,
  generateJobId,
} from "../utils/remote-jobs.js";
import fs from "fs";
import path from "path";
import {
  isRemotePathWithinRoot,
  normalizeRemotePath,
} from "../utils/remote-path.js";
import type { Duplex } from "node:stream";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";

const require = createRequire(import.meta.url);

type RunCommandOptions = {
  timeout?: number;
  prevalidatedInternalCommand?: boolean;
  statusProbe?: boolean;
};

type LocalPathPurpose = "read" | "write";

type ShellCommandMatch = {
  output: string;
  exitCode: number;
  remainder: string;
};

/**
 * Incremental marker scanner state.
 *
 * Scanning the accumulated buffer on every chunk is quadratic, and not only
 * because of the repeated comparisons: `indexOf` needs a flat string, so each
 * call re-flattens the rope built by the appends and copies the whole buffer
 * again. `tail` therefore holds just the text that could still start a marker —
 * the previous scan already ruled out everything before it — so each chunk is
 * examined once against a short string, and the accumulated buffer is only
 * touched when a complete marker has been located.
 *
 * `tailStart` is the absolute index of `tail[0]` within that buffer, which is
 * what turns a tail-relative hit back into an absolute position.
 */
type ShellScanState = {
  outputStartIndex: number;
  tail: string;
  tailStart: number;
  countedOutputEndIndex: number;
  capturedOutputBytes: number;
};

type SshAuthMethod =
  | "none"
  | "password"
  | "publickey"
  | "agent"
  | "keyboard-interactive"
  | "hostbased";

type SshClientConfig = Record<string, unknown> & {
  keyboard?: (
    name: string,
    instructions: string,
    instructionsLang: string,
    prompts: Prompt[],
    finish: (responses: string[]) => void,
  ) => void;
};

const ANSI_OSC_PATTERN = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const ANSI_CSI_PATTERN = /\u001b\[[0-?]*[ -/]*[@-~]/g;

// Matches the exit code that `buildShellCommandScript` prints right after the
// end marker prefix, anchored so it can only be read at the expected offset.
const SHELL_EXIT_CODE_PATTERN = /^(-?\d+)__(?:\r)?\n/;
const SHELL_EXIT_CODE_MAX_LENGTH = 32;

const COMMAND_TEMPLATE_PLACEHOLDER = "<command>";
const QUOTED_COMMAND_TEMPLATE_PLACEHOLDER = "<quotedCommand>";
const DEFAULT_CONNECTION_TIMEOUT_MS = 30000;
const DEFAULT_COMMAND_TIMEOUT_MS = 30000;
const DEFAULT_JOB_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_KEEPALIVE_INTERVAL_MS = 10000;
const DEFAULT_KEEPALIVE_COUNT_MAX = 3;
const DEFAULT_SFTP_TIMEOUT_MS = 300000;
const DEFAULT_MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const DEFAULT_READ_FILE_BYTES = 64 * 1024;
const MAX_DIRECTORY_TRANSFER_FILES = 2000;

// ssh2's SFTP ReadStream/WriteStream keep a single request in flight, so
// transfer throughput is capped at one chunk per round trip regardless of the
// available bandwidth. fastGet/fastPut pipeline `concurrency` chunks instead,
// which is what makes large transfers usable on high latency links.
const SFTP_FAST_TRANSFER_OPTIONS = {
  concurrency: 64,
  chunkSize: 32 * 1024,
} as const;

// Under this size the streaming path already completes in a couple of round
// trips, so the extra stat fastGet needs would cost more than the concurrency
// saves. Staying on the streaming path below the threshold also keeps the
// existing behaviour for files whose reported size is unusable: fastGet/fastPut
// plan their chunks from that size and treat `size <= 0` as "nothing to
// transfer", which would silently produce an empty file for pseudo files such
// as /proc/cpuinfo.
const SFTP_FAST_TRANSFER_MIN_BYTES = 256 * 1024;

// 远端仍由 Shell 解析。仅允许简单命令及空格分隔的字面参数，
// 不对原文做解码或重写，确保权限正则检查的内容与提交的命令一致。
// 等号只能出现在参数内部，避免将前置环境变量赋值当作命令名。
const SIMPLE_WHITELIST_COMMAND =
  /^[\p{L}\p{M}\p{N}_./+@:-]+(?: +[\p{L}\p{M}\p{N}_./+@:-][\p{L}\p{M}\p{N}_./+@:=,-]*)*$/u;

function applyCommandTemplate(template: string, command: string): string {
  const quotedCommand = shellQuote(command);
  return template
    .split(QUOTED_COMMAND_TEMPLATE_PLACEHOLDER)
    .join(quotedCommand)
    .split(`'${COMMAND_TEMPLATE_PLACEHOLDER}'`)
    .join(quotedCommand)
    .split(`"${COMMAND_TEMPLATE_PLACEHOLDER}"`)
    .join(quotedCommand)
    .split(COMMAND_TEMPLATE_PLACEHOLDER)
    .join(command);
}

/**
 * Heuristic used by read-file: NUL bytes, or a noticeable share of invalid
 * UTF-8. A page cut may split a multi-byte character at either end, so up to
 * three replacement characters at each edge are forgiven.
 */
function looksBinary(buffer: Buffer): boolean {
  if (buffer.includes(0)) {
    return true;
  }
  const text = buffer
    .toString("utf8")
    .replace(/^\uFFFD{1,3}/, "")
    .replace(/\uFFFD{1,3}$/, "");
  if (text.length === 0) {
    return false;
  }
  const invalid = text.split("\uFFFD").length - 1;
  return invalid / text.length > 0.05;
}

/**
 * The caller cannot see the process working directory or the server's path
 * configuration, so a rejection that only says "must be within an allowed path"
 * leaves it nothing to correct against. Name the roots instead.
 */
function describeAllowedRoots(
  kind: "local" | "remote",
  allowedRoots: string[],
): string {
  return `Allowed ${kind} paths for this connection: ${allowedRoots.join(", ")}.`;
}

function isPathWithinRoot(candidate: string, root: string): boolean {
  const relativePath = path.relative(root, candidate);
  return (
    relativePath === "" ||
    (relativePath !== "" &&
      !relativePath.startsWith("..") &&
      !path.isAbsolute(relativePath))
  );
}

function redactProxyUrl(proxyUrl: URL): string {
  const redactedUrl = new URL(proxyUrl.toString());
  if (redactedUrl.username) {
    redactedUrl.username = "***";
  }
  if (redactedUrl.password) {
    redactedUrl.password = "***";
  }
  return redactedUrl.toString();
}

function normalizeUrlHostname(hostname: string): string {
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

function formatHostPort(host: string, port: number): string {
  const formattedHost = host.includes(":") && !host.startsWith("[")
    ? `[${host}]`
    : host;
  return `${formattedHost}:${port}`;
}

function parseProxyPort(proxyUrl: URL, defaultPort?: number): number {
  const port = proxyUrl.port
    ? Number.parseInt(proxyUrl.port, 10)
    : defaultPort;
  if (!port || !Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error("Proxy URL must include a valid port");
  }
  return port;
}

function isPasswordPrompt(prompt: string): boolean {
  const promptText = prompt.toLowerCase();
  return promptText.includes("password") || promptText.includes("密码");
}

function isAuthMethodAllowedByServer(
  method: SshAuthMethod,
  methodsLeft: string[] | null,
): boolean {
  if (methodsLeft === null) {
    return true;
  }

  // ssh-agent uses the SSH publickey protocol method.
  if (method === "agent") {
    return methodsLeft.includes("publickey");
  }

  return methodsLeft.includes(method);
}

// Only errors delivered before ssh2 hands us a channel can enter recovery.
class ChannelOpenError extends ToolError {
  constructor(
    code: "COMMAND_EXECUTION_ERROR" | "SFTP_ERROR",
    message: string,
    safeToRetry: boolean,
  ) {
    super(code, message, safeToRetry);
  }
}

// ssh2 supplies a numeric reason for CHANNEL_OPEN_FAILURE. PTY setup
// precedes exec. "Unable to exec" can also mean the reply was lost.
function execWasNotSent(error: Error): boolean {
  return (
    ("reason" in error && typeof error.reason === "number") ||
    error.message === "Unable to request a pseudo-terminal"
  );
}

type ChannelState = { failed: boolean; busy: number };

/**
 * SSH Connection Manager class
 */
export class SSHConnectionManager {
  private static instance: SSHConnectionManager;
  private clients: Map<string, Client> = new Map();
  private configs: SshConnectionConfigMap = {};
  private readonly channelStates = new WeakMap<Client, ChannelState>();
  private readonly sftpOwners = new WeakMap<SFTPWrapper, ChannelState>();
  private connected: Map<string, boolean> = new Map();
  private statusCache: Map<string, ServerStatus> = new Map();
  private pendingConnections: Map<string, Promise<void>> = new Map();
  private pendingStatusCollections: Map<string, NodeJS.Timeout> = new Map();
  private commandWhitelistRegexes: Map<string, RegExp[]> = new Map();
  private commandBlacklistRegexes: Map<string, RegExp[]> = new Map();
  private shellStreams: Map<string, ClientChannel> = new Map();
  private shellReady: Map<string, boolean> = new Map();
  private shellQueues: Map<string, Promise<unknown>> = new Map();
  private shellBuffers: Map<string, string> = new Map();
  // A multi-byte character can be split across two TCP chunks, so the channel
  // needs one decoder for its whole lifetime rather than a decode per chunk.
  private shellDecoders: Map<string, StringDecoder> = new Map();
  private defaultName: string = "default";

  private constructor() {}

  /**
   * Get singleton instance
   */
  public static getInstance(): SSHConnectionManager {
    if (!SSHConnectionManager.instance) {
      SSHConnectionManager.instance = new SSHConnectionManager();
    }
    return SSHConnectionManager.instance;
  }

  /**
   * Batch set SSH configurations
   */
  public setConfig(
    configs: SshConnectionConfigMap,
    defaultName?: string,
  ): void {
    this.disconnect();

    this.commandWhitelistRegexes.clear();
    this.commandBlacklistRegexes.clear();

    for (const [name, config] of Object.entries(configs)) {
      this.commandWhitelistRegexes.set(
        name,
        this.compilePatterns(config.commandWhitelist, name, "whitelist"),
      );
      this.commandBlacklistRegexes.set(
        name,
        this.compilePatterns(config.commandBlacklist, name, "blacklist"),
      );
    }

    this.configs = configs;
    if (defaultName && configs[defaultName]) {
      this.defaultName = defaultName;
    } else if (Object.keys(configs).length > 0) {
      this.defaultName = Object.keys(configs)[0];
    }
  }

  /**
   * Get specified connection configuration
   */
  public getConfig(name?: string): SSHConfig {
    const key = name || this.defaultName;
    if (!this.configs[key]) {
      throw new Error(`SSH configuration for '${key}' not set`);
    }
    return this.configs[key];
  }

  /**
   * Batch connect all configured SSH connections
   */
  public async connectAll(): Promise<void> {
    const names = Object.keys(this.configs);
    const results = await Promise.allSettled(
      names.map((name) => this.connect(name)),
    );
    const failures = results
      .map((result, index) => ({ result, name: names[index] }))
      .filter(
        (entry): entry is {
          result: PromiseRejectedResult;
          name: string;
        } => entry.result.status === "rejected",
      );

    if (failures.length > 0) {
      throw new ToolError(
        "SSH_CONNECTION_FAILED",
        failures
          .map(
            ({ name, result }) =>
              `[${name}] ${
                result.reason instanceof Error
                  ? result.reason.message
                  : String(result.reason)
              }`,
          )
          .join("; "),
        true,
      );
    }
  }

  /**
   * Connect to SSH with specified name
   */
  public async connect(name?: string): Promise<void> {
    const key = name || this.defaultName;
    if (this.hasUsableConnection(key)) {
      return;
    }

    const existingConnection = this.pendingConnections.get(key);
    if (existingConnection) {
      await existingConnection;
      return;
    }

    const config = this.getConfig(key);
    const connectionPromise = this.connectWithKeyFallbacks(key, config);

    this.pendingConnections.set(key, connectionPromise);

    try {
      await connectionPromise;
    } finally {
      // 只清理本次流程，避免旧流程结束时删除后来建立的连接任务。
      if (this.pendingConnections.get(key) === connectionPromise) {
        this.pendingConnections.delete(key);
      }
    }
  }

  /**
   * OpenSSH 风格的默认身份文件回退：主私钥被服务器拒绝认证时，依次换用 config.privateKeyFallbacks 中的后续密钥重建连接。只有"自动启用 ~/.ssh 默认身份文件"的场景会带回退链，显式指定的认证方式保持单次尝试；网络不通、握手超时等非认证失败不触发重试。
   */
  private async connectWithKeyFallbacks(
    key: string,
    config: SSHConfig,
  ): Promise<void> {
    const candidates = config.privateKeyFallbacks?.length
      ? [config.privateKey, ...config.privateKeyFallbacks]
      : [config.privateKey];

    let lastError: unknown;
    for (let i = 0; i < candidates.length; i++) {
      const attemptConfig =
        candidates[i] === config.privateKey
          ? config
          : { ...config, privateKey: candidates[i] };
      try {
        await this.connectOnce(key, attemptConfig);
        return;
      } catch (error) {
        lastError = error;
        if (
          i === candidates.length - 1 ||
          !this.isAuthenticationFailure(error)
        ) {
          throw error;
        }
        Logger.log(
          `Authentication with default identity file rejected for [${key}], trying the next default identity file`,
          "info",
        );
      }
    }
    throw lastError;
  }

  /**
   * 判断连接失败是否属于"服务器拒绝认证凭据"：ssh2 对公钥被拒统一抛出 All configured authentication methods failed，
   * 个别服务器直接回 Authentication failure。只有认证被拒才值得换下一把默认身份文件重试，其余失败重试没有意义。
   */
  private isAuthenticationFailure(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return /authentication (?:methods failed|failure)|no matching authentication/i.test(
      message,
    );
  }

  /**
   * 用给定配置发起一次连接尝试（含就绪后的会话初始化），失败时抛出。
   */
  private async connectOnce(key: string, config: SSHConfig): Promise<void> {
    const client = this.createClient();
    await new Promise<void>(async (resolve, reject) => {
      let settled = false;
      const timeoutMs = this.getConnectionTimeoutMs(config);
      const timeoutId = setTimeout(() => {
        rejectOnce(
          new ToolError(
            "SSH_CONNECTION_TIMEOUT",
            `SSH connection [${key}] timed out after ${timeoutMs}ms`,
            true,
          ),
        );
        this.invalidateConnection(key);
        try {
          client.destroy();
        } catch {
          // Ignore cleanup errors during connection timeout.
        }
      }, timeoutMs);

      const clearConnectionTimeout = () => clearTimeout(timeoutId);

      const resolveOnce = () => {
        if (settled) {
          return;
        }
        settled = true;
        clearConnectionTimeout();
        resolve();
      };

      const rejectOnce = (error: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        clearConnectionTimeout();
        reject(error);
      };

      client.on("ready", async () => {
        Logger.log(
          `Successfully connected to SSH server [${key}] ${config.host}:${config.port}`,
        );

        try {
          if (this.getTransportMode(config) === "shell") {
            await this.initializeShellSession(client, key, config);
          }

          this.clients.set(key, client);
          this.connected.set(key, true);
          this.scheduleStatusCollection(key);
          resolveOnce();
        } catch (error) {
          this.connected.set(key, false);
          this.cleanupShellState(key, true);
          try {
            client.end();
          } catch {
            // Ignore cleanup errors during failed initialization.
          }
          rejectOnce(
            error instanceof ToolError
              ? error
              : new ToolError(
                  "SSH_CONNECTION_FAILED",
                  `SSH connection [${key}] failed: ${(error as Error).message}`,
                  true,
                ),
          );
        }
      });

      client.on("error", (err: Error) => {
        // 失败尝试的迟到事件不能修改后续换钥尝试的状态。
        if (settled && this.clients.get(key) !== client) {
          return;
        }
        this.connected.set(key, false);
        if (this.clients.get(key) === client || this.shellStreams.has(key)) {
          this.invalidateConnection(key);
        }
        rejectOnce(
          new ToolError(
            "SSH_CONNECTION_FAILED",
            `SSH connection [${key}] failed: ${err.message}`,
            true,
          ),
        );
      });

      client.on("close", () => {
        if (!settled || this.clients.get(key) === client) {
          this.clearConnectionState(key);
        }
        Logger.log(`SSH connection [${key}] closed`, "info");
      });

      try {
        const { keyboard, ...sshConfig } = await this.buildClientConfig(key, config);
        // ssh2 通过事件下发交互提示，必须在连接前注册应答回调。
        if (keyboard) {
          client.on("keyboard-interactive", keyboard);
        }
        client.connect(sshConfig);
      } catch (error) {
        rejectOnce(error);
      }
    });
  }

  /**
   * Get SSH Client with specified name
   */
  public getClient(name?: string): Client {
    const key = name || this.defaultName;
    const client = this.clients.get(key);
    if (!client) {
      throw new Error(`SSH client for '${key}' not connected`);
    }
    return client;
  }

  /**
   * Execute SSH command
   */
  public async executeCommand(
    cmdString: string,
    directory?: string,
    name?: string,
    options: { timeout?: number } = {},
  ): Promise<string> {
    return this.runCommandInternal(cmdString, directory, name, {
      timeout: options.timeout,
    });
  }

  private async checkedSftpPath(
    sftp: SFTPWrapper,
    file: string,
    name: string | undefined,
    creating: boolean,
  ): Promise<string> {
    const config = this.getConfig(name);
    if (!config.allowedRemotePaths?.length) return file;
    const timeout = this.getSftpTimeoutMs(config);
    return this.withTimeout(
      resolveSftpPath(sftp, file, config.allowedRemotePaths, creating),
      timeout,
      () => this.invalidateConnection(name || this.defaultName),
      `SFTP path verification timed out after ${timeout}ms`,
    );
  }

  /**
   * Upload file
   */
  private validateLocalPath(
    localPath: string,
    name?: string,
    purpose: LocalPathPurpose = "read",
  ): string {
    if (typeof localPath !== "string" || localPath.length === 0) {
      throw new ToolError(
        "LOCAL_PATH_NOT_ALLOWED",
        "Local path must be a non-empty string.",
        false,
      );
    }
    if (localPath.includes("\0")) {
      throw new ToolError(
        "LOCAL_PATH_NOT_ALLOWED",
        "Local path must not contain null bytes.",
        false,
      );
    }

    const resolvedPath = path.resolve(localPath);
    const allowedRoots = this.getAllowedLocalRoots(name);
    if (allowedRoots.length === 0) {
      throw new ToolError(
        "LOCAL_PATH_NOT_ALLOWED",
        "Local transfers are disabled by an empty allowedLocalPaths list.",
        false,
      );
    }
    const parentPath = path.dirname(resolvedPath);
    const existingPath = this.tryRealpath(resolvedPath);
    const parentRealPath = this.tryRealpath(parentPath);

    let pathToCheck = existingPath;
    if (!pathToCheck && parentRealPath) {
      pathToCheck = path.join(parentRealPath, path.basename(resolvedPath));
    }
    if (!pathToCheck) {
      pathToCheck = resolvedPath;
    }

    if (purpose === "write" && !parentRealPath) {
      throw new ToolError(
        "LOCAL_PATH_NOT_ALLOWED",
        `Local path parent directory must exist and be within an allowed local path. Resolved to: ${resolvedPath}. ${describeAllowedRoots(
          "local",
          allowedRoots,
        )}`,
        false,
      );
    }

    const isAllowed = allowedRoots.some((allowedRoot) =>
      isPathWithinRoot(pathToCheck, allowedRoot),
    );
    // 下载通过同目录临时文件和 rename 写入，还需校验目录项本身的位置。
    const writePath = purpose === "write" && parentRealPath
      ? path.join(parentRealPath, path.basename(resolvedPath))
      : undefined;
    const canReplace = !writePath || allowedRoots.some((root) =>
      isPathWithinRoot(writePath, root),
    );

    if (!isAllowed || !canReplace) {
      throw new ToolError(
        "LOCAL_PATH_NOT_ALLOWED",
        `Path traversal detected. Local path resolved to: ${canReplace ? pathToCheck : writePath}. ${describeAllowedRoots(
          "local",
          allowedRoots,
        )}`,
        false,
      );
    }
    return resolvedPath;
  }

  private getAllowedLocalRoots(name?: string): string[] {
    const config = this.getConfig(name);
    // 仅在完全未配置时使用工作目录。显式空列表拒绝全部本地传输。
    const roots = config.allowedLocalPaths === undefined ? [process.cwd()] : config.allowedLocalPaths;
    return roots
      .filter((allowedPath) => allowedPath.trim().length > 0)
      .map((allowedPath) => {
        const resolvedRoot = path.resolve(allowedPath);
        return this.tryRealpath(resolvedRoot) || resolvedRoot;
      });
  }

  private tryRealpath(localPath: string): string | undefined {
    try {
      return fs.realpathSync.native(localPath);
    } catch {
      return undefined;
    }
  }

  private validateRemotePath(remotePath: string, name?: string): string {
    if (typeof remotePath !== "string" || remotePath.length === 0) {
      throw new ToolError(
        "REMOTE_PATH_NOT_ALLOWED",
        "Remote path must be a non-empty string.",
        false,
      );
    }
    if (remotePath.includes("\0")) {
      throw new ToolError(
        "REMOTE_PATH_NOT_ALLOWED",
        "Remote path must not contain null bytes.",
        false,
      );
    }
    let resolvedPath: string;
    try {
      resolvedPath = normalizeRemotePath(remotePath);
    } catch (error) {
      throw new ToolError(
        "REMOTE_PATH_NOT_ALLOWED",
        (error as Error).message,
        false,
      );
    }
    const config = this.getConfig(name);
    const allowedRoots = (config.allowedRemotePaths || []).map(
      (allowedRoot) => {
        try {
          return normalizeRemotePath(allowedRoot);
        } catch (error) {
          throw new ToolError(
            "REMOTE_PATH_NOT_ALLOWED",
            `Invalid allowedRemotePaths entry "${allowedRoot}": ${(error as Error).message}`,
            false,
          );
        }
      },
    );

    if (allowedRoots.length === 0) {
      return resolvedPath;
    }

    const isAllowed = allowedRoots.some((allowedRoot) =>
      isRemotePathWithinRoot(resolvedPath, allowedRoot),
    );

    if (!isAllowed) {
      throw new ToolError(
        "REMOTE_PATH_NOT_ALLOWED",
        `Remote path is not within the configured allowedRemotePaths. Resolved to: ${resolvedPath}. ${describeAllowedRoots(
          "remote",
          allowedRoots,
        )}`,
        false,
      );
    }
    return resolvedPath;
  }

  /**
   * Upload file
   */
  public async upload(
    localPath: string,
    remotePath: string,
    name?: string,
  ): Promise<string> {
    this.assertSftpAllowed(this.getConfig(name));

    const validatedLocalPath = this.validateLocalPath(localPath, name, "read");
    let validatedRemotePath = this.validateRemotePath(remotePath, name);

    const localStats = await fs.promises
      .stat(validatedLocalPath)
      .catch(() => undefined);
    if (localStats?.isDirectory()) {
      return this.uploadDirectory(validatedLocalPath, validatedRemotePath, name);
    }

    const { sftp, key, timeoutMs: sftpTimeoutMs } = await this.openSftpFor(name);

    try {
      validatedRemotePath = await this.checkedSftpPath(sftp, validatedRemotePath, name, true);
      const localSize = await this.getLocalSizeForFastTransfer(
        validatedLocalPath,
      );

      if (localSize === undefined) {
        await this.withTimeout(
          pipeline(
            fs.createReadStream(validatedLocalPath),
            sftp.createWriteStream(validatedRemotePath),
          ),
          sftpTimeoutMs,
          () => this.invalidateConnection(key),
          `SFTP upload timed out after ${sftpTimeoutMs}ms`,
        );
      } else {
        await this.withTimeout(
          new Promise<void>((resolve, reject) => {
            sftp.fastPut(
              validatedLocalPath,
              validatedRemotePath,
              SFTP_FAST_TRANSFER_OPTIONS,
              (err) => (err ? reject(err) : resolve()),
            );
          }),
          sftpTimeoutMs,
          () => this.invalidateConnection(key),
          `SFTP upload timed out after ${sftpTimeoutMs}ms`,
        );
        await this.appendUploadTail(
          sftp,
          validatedLocalPath,
          validatedRemotePath,
          localSize,
          sftpTimeoutMs,
          key,
        );
      }
      return "File uploaded successfully";
    } catch (error) {
      if (error instanceof ToolError) {
        throw error;
      }
      if (this.errorPathMatches(error, validatedLocalPath)) {
        throw new ToolError(
          "LOCAL_FILE_READ_FAILED",
          `Failed to read local file: ${(error as Error).message}`,
          false,
        );
      }
      throw new ToolError(
        "SFTP_ERROR",
        `File upload failed: ${(error as Error).message}`,
        true,
      );
    } finally {
      this.closeSftp(sftp);
    }
  }

  /**
   * Download file
   */
  public async download(
    remotePath: string,
    localPath: string,
    name?: string,
  ): Promise<string> {
    this.assertSftpAllowed(this.getConfig(name));

    const validatedLocalPath = this.validateLocalPath(localPath, name, "write");
    let validatedRemotePath = this.validateRemotePath(remotePath, name);
    const { sftp, key, timeoutMs: sftpTimeoutMs } = await this.openSftpFor(name);
    const tempLocalPath = `${validatedLocalPath}.tmp-${process.pid}-${Date.now()}-${Math.random()
      .toString(16)
      .slice(2)}`;

    try {
      validatedRemotePath = await this.checkedSftpPath(sftp, validatedRemotePath, name, false);
      const remoteStats = await this.statRemote(sftp, validatedRemotePath).catch(
        () => undefined,
      );
      if (remoteStats?.isDirectory()) {
        return await this.downloadDirectory(
          sftp,
          validatedRemotePath,
          validatedLocalPath,
          name,
        );
      }

      const remoteSize = await this.getRemoteSizeForFastTransfer(
        sftp,
        validatedRemotePath,
        sftpTimeoutMs,
        key,
      );

      if (remoteSize === undefined) {
        await this.withTimeout(
          pipeline(
            sftp.createReadStream(validatedRemotePath),
            fs.createWriteStream(tempLocalPath, { flags: "wx" }),
          ),
          sftpTimeoutMs,
          () => this.invalidateConnection(key),
          `SFTP download timed out after ${sftpTimeoutMs}ms`,
        );
      } else {
        // fastGet opens the destination with "w", which would drop the
        // exclusive-create guarantee the streaming path gets from "wx".
        // Claiming the temp name first keeps it.
        await fs.promises.writeFile(tempLocalPath, "", { flag: "wx" });
        await this.withTimeout(
          new Promise<void>((resolve, reject) => {
            sftp.fastGet(
              validatedRemotePath,
              tempLocalPath,
              SFTP_FAST_TRANSFER_OPTIONS,
              (err) => (err ? reject(err) : resolve()),
            );
          }),
          sftpTimeoutMs,
          () => this.invalidateConnection(key),
          `SFTP download timed out after ${sftpTimeoutMs}ms`,
        );
        await this.appendDownloadTail(
          sftp,
          validatedRemotePath,
          tempLocalPath,
          sftpTimeoutMs,
          key,
        );
      }
      await fs.promises.rename(tempLocalPath, validatedLocalPath);
      return "File downloaded successfully";
    } catch (error) {
      await this.unlinkIfExists(tempLocalPath);
      if (error instanceof ToolError) {
        throw error;
      }
      if (
        this.errorPathMatches(error, tempLocalPath) ||
        this.errorPathMatches(error, validatedLocalPath)
      ) {
        throw new ToolError(
          "LOCAL_FILE_WRITE_FAILED",
          `Failed to save file: ${(error as Error).message}`,
          false,
        );
      }
      throw new ToolError(
        "SFTP_ERROR",
        `File download failed: ${(error as Error).message}`,
        true,
      );
    } finally {
      this.closeSftp(sftp);
    }
  }

  private assertSftpAllowed(config: SSHConfig): void {
    if (this.getTransportMode(config) === "shell") {
      throw new ToolError(
        "UNSUPPORTED_IN_SHELL_MODE",
        "Current bastion shell mode does not support SFTP upload/download.",
        false,
      );
    }
  }

  private async openSftpFor(name?: string): Promise<{
    sftp: SFTPWrapper;
    key: string;
    timeoutMs: number;
  }> {
    const config = this.getConfig(name);
    this.assertSftpAllowed(config);
    const key = name || this.defaultName;
    const client = await this.ensureConnected(name);
    const timeoutMs = this.getSftpTimeoutMs(config);
    const sftp = await this.withChannelRecovery(key, client, (current) =>
      this.withTimeout(
        this.openSftp(current),
        timeoutMs,
        () => this.invalidateConnection(key, current),
        `SFTP open timed out after ${timeoutMs}ms`,
      ),
    );
    return { sftp, key, timeoutMs };
  }

  /**
   * Read a slice of a remote text file over SFTP. Refuses binary content
   * (NUL bytes) instead of dumping it into the conversation.
   */
  public async readFile(
    remotePath: string,
    options: { offset?: number; length?: number } = {},
    name?: string,
  ): Promise<string> {
    let validatedRemotePath = this.validateRemotePath(remotePath, name);
    const { sftp, key, timeoutMs } = await this.openSftpFor(name);
    const offset = options.offset ?? 0;
    const length = options.length ?? DEFAULT_READ_FILE_BYTES;

    try {
      validatedRemotePath = await this.checkedSftpPath(sftp, validatedRemotePath, name, false);
      const stats = await this.withTimeout(
        this.statRemote(sftp, validatedRemotePath),
        timeoutMs,
        () => this.invalidateConnection(key),
        `SFTP stat timed out after ${timeoutMs}ms`,
      );
      if (stats.isDirectory()) {
        throw new ToolError(
          "SFTP_ERROR",
          `${validatedRemotePath} is a directory; use execute-command with ls to list it.`,
          false,
        );
      }

      const total = stats.size;
      const start = Math.min(offset, total);
      const end = Math.min(total, start + length);
      const chunks: Buffer[] = [];
      if (end > start) {
        await this.withTimeout(
          pipeline(
            sftp.createReadStream(validatedRemotePath, {
              start,
              end: end - 1,
            }),
            async function (source: AsyncIterable<Buffer>) {
              for await (const chunk of source) {
                chunks.push(chunk);
              }
            },
          ),
          timeoutMs,
          () => this.invalidateConnection(key),
          `SFTP read timed out after ${timeoutMs}ms`,
        );
      }

      const buffer = Buffer.concat(chunks);
      if (looksBinary(buffer)) {
        throw new ToolError(
          "SFTP_ERROR",
          `${validatedRemotePath} looks like a binary file; use download instead.`,
          false,
        );
      }

      const header = `[file] ${validatedRemotePath}\n[bytes] ${start}-${end} of ${total}${
        end < total ? ` (next offset ${end})` : " (end of file)"
      }\n---\n`;
      return header + buffer.toString("utf8");
    } catch (error) {
      if (error instanceof ToolError) {
        throw error;
      }
      throw new ToolError(
        "SFTP_ERROR",
        `File read failed: ${(error as Error).message}`,
        true,
      );
    } finally {
      this.closeSftp(sftp);
    }
  }

  /**
   * Write text content to a remote file over SFTP, so multi-line content and
   * quotes never pass through shell quoting.
   */
  public async writeFile(
    remotePath: string,
    content: string,
    options: { append?: boolean; mode?: number } = {},
    name?: string,
  ): Promise<string> {
    let validatedRemotePath = this.validateRemotePath(remotePath, name);
    const { sftp, key, timeoutMs } = await this.openSftpFor(name);
    const data = Buffer.from(content, "utf8");

    try {
      validatedRemotePath = await this.checkedSftpPath(sftp, validatedRemotePath, name, true);
      await this.withTimeout(
        pipeline(
          Readable.from([data]),
          sftp.createWriteStream(validatedRemotePath, {
            flags: options.append ? "a" : "w",
            ...(options.mode !== undefined ? { mode: options.mode } : {}),
          }),
        ),
        timeoutMs,
        () => this.invalidateConnection(key),
        `SFTP write timed out after ${timeoutMs}ms`,
      );
      return `${options.append ? "Appended" : "Wrote"} ${data.length} bytes to ${validatedRemotePath}`;
    } catch (error) {
      if (error instanceof ToolError) {
        throw error;
      }
      throw new ToolError(
        "SFTP_ERROR",
        `File write failed: ${(error as Error).message}`,
        true,
      );
    } finally {
      this.closeSftp(sftp);
    }
  }

  private mkdirRemote(sftp: SFTPWrapper, remoteDir: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      sftp.mkdir(remoteDir, (err) => {
        if (!err) {
          resolve();
          return;
        }
        // Most servers only report a generic failure when the directory
        // already exists, so check before deciding it is a real error.
        sftp.stat(remoteDir, (statErr, stats) =>
          !statErr && stats.isDirectory() ? resolve() : reject(err),
        );
      });
    });
  }

  private readdirRemote(
    sftp: SFTPWrapper,
    remoteDir: string,
  ): Promise<Array<{ filename: string; attrs: Stats }>> {
    return new Promise((resolve, reject) => {
      sftp.readdir(remoteDir, (err, list) =>
        err ? reject(err) : resolve(list),
      );
    });
  }

  /**
   * Upload a local directory tree file by file, reusing the single-file path
   * (path validation, fast transfer, timeouts). Symlinks are skipped.
   */
  private async uploadDirectory(
    localDir: string,
    remoteDir: string,
    name?: string,
  ): Promise<string> {
    const files: Array<{ local: string; remote: string }> = [];
    const dirs: string[] = [remoteDir];
    let skipped = 0;

    const walk = async (local: string, remote: string): Promise<void> => {
      for (const entry of await fs.promises.readdir(local, {
        withFileTypes: true,
      })) {
        const localChild = path.join(local, entry.name);
        const remoteChild = path.posix.join(remote, entry.name);
        if (entry.isDirectory()) {
          dirs.push(remoteChild);
          await walk(localChild, remoteChild);
        } else if (entry.isFile()) {
          files.push({ local: localChild, remote: remoteChild });
        } else {
          skipped++;
        }
        if (files.length > MAX_DIRECTORY_TRANSFER_FILES) {
          throw new ToolError(
            "SFTP_ERROR",
            `Directory has more than ${MAX_DIRECTORY_TRANSFER_FILES} files; archive it (tar) and upload the archive instead.`,
            false,
          );
        }
      }
    };
    await walk(localDir, remoteDir);

    const { sftp, key, timeoutMs } = await this.openSftpFor(name);
    try {
      for (const dir of dirs) {
        const validatedDir = await this.checkedSftpPath(
          sftp, this.validateRemotePath(dir, name), name, true,
        );
        await this.withTimeout(
          this.mkdirRemote(sftp, validatedDir),
          timeoutMs,
          () => this.invalidateConnection(key),
          `SFTP mkdir timed out after ${timeoutMs}ms`,
        );
      }
    } catch (error) {
      if (error instanceof ToolError) {
        throw error;
      }
      throw new ToolError(
        "SFTP_ERROR",
        `Creating remote directory failed: ${(error as Error).message}`,
        true,
      );
    } finally {
      this.closeSftp(sftp);
    }

    for (const file of files) {
      try {
        await this.upload(file.local, file.remote, name);
      } catch (error) {
        throw new ToolError(
          (error as ToolError).code ?? "SFTP_ERROR",
          `Uploaded ${files.indexOf(file)} of ${files.length} files before failing on ${file.local}: ${(error as Error).message}`,
          (error as ToolError).retriable ?? true,
        );
      }
    }
    return `Directory uploaded: ${files.length} files to ${remoteDir}${
      skipped ? ` (${skipped} non-regular entries such as symlinks skipped)` : ""
    }`;
  }

  /**
   * Download a remote directory tree file by file, reusing the single-file
   * path. `sftp` is the caller's already open session, used only for listing.
   */
  private async downloadDirectory(
    sftp: SFTPWrapper,
    remoteDir: string,
    localDir: string,
    name?: string,
  ): Promise<string> {
    const files: Array<{ remote: string; local: string }> = [];
    const localDirs: string[] = [localDir];
    let skipped = 0;
    const key = name || this.defaultName;
    const timeoutMs = this.getSftpTimeoutMs(this.getConfig(name));

    const walk = async (remote: string, local: string): Promise<void> => {
      remote = await this.checkedSftpPath(sftp, this.validateRemotePath(remote, name), name, false);
      const entries = await this.withTimeout(
        this.readdirRemote(sftp, remote),
        timeoutMs,
        () => this.invalidateConnection(key),
        `SFTP readdir timed out after ${timeoutMs}ms`,
      );
      for (const { filename, attrs } of entries) {
        if (filename === "." || filename === "..") {
          continue;
        }
        // 远端目录项只能是单个文件名，避免跨目录路径逃出下载目标。
        if (!filename || /[\/\\\0]/.test(filename)) {
          throw new ToolError(
            "SFTP_ERROR",
            `Invalid remote directory entry: ${JSON.stringify(filename)}`,
            false,
          );
        }
        const remoteChild = path.posix.join(remote, filename);
        const localChild = path.join(local, filename);
        if (attrs.isDirectory()) {
          localDirs.push(localChild);
          await walk(remoteChild, localChild);
        } else if (attrs.isFile()) {
          files.push({ remote: remoteChild, local: localChild });
        } else {
          skipped++;
        }
        if (files.length > MAX_DIRECTORY_TRANSFER_FILES) {
          throw new ToolError(
            "SFTP_ERROR",
            `Directory has more than ${MAX_DIRECTORY_TRANSFER_FILES} files; archive it (tar) on the server and download the archive instead.`,
            false,
          );
        }
      }
    };
    await walk(remoteDir, localDir);

    for (const dir of localDirs) {
      // 按父子顺序逐个校验，现有符号链接不能将建目录操作引向白名单之外。
      const validatedDir = this.validateLocalPath(dir, name, "write");
      await fs.promises.mkdir(validatedDir, { recursive: true });
    }
    for (const file of files) {
      try {
        await this.download(file.remote, file.local, name);
      } catch (error) {
        throw new ToolError(
          (error as ToolError).code ?? "SFTP_ERROR",
          `Downloaded ${files.indexOf(file)} of ${files.length} files before failing on ${file.remote}: ${(error as Error).message}`,
          (error as ToolError).retriable ?? true,
        );
      }
    }
    return `Directory downloaded: ${files.length} files to ${localDir}${
      skipped ? ` (${skipped} non-regular entries such as symlinks skipped)` : ""
    }`;
  }

  private openSftp(client: Client): Promise<SFTPWrapper> {
    return new Promise<SFTPWrapper>((resolve, reject) => {
      client.sftp((err: Error | undefined, sftp: SFTPWrapper) => {
        if (err) {
          reject(
            new ChannelOpenError(
              "SFTP_ERROR",
              `SFTP connection failed: ${err.message}`,
              true,
            ),
          );
          return;
        }

        const state = this.channelState(client);
        state.failed = false;
        // Keep the connection busy through the transfer, not just the open.
        state.busy++;
        this.sftpOwners.set(sftp, state);
        resolve(sftp);
      });
    });
  }

  private statRemote(
    sftp: SFTPWrapper,
    remotePath: string,
  ): Promise<Stats> {
    return new Promise<Stats>((resolve, reject) => {
      sftp.stat(remotePath, (err, stats) =>
        err ? reject(err) : resolve(stats),
      );
    });
  }

  /**
   * Size to hand to the concurrent transfer path, or undefined to stay on the
   * streaming path. Anything unexpected — a missing file, a directory, a
   * server without stat support — falls back so the streaming path reports the
   * same error it reports today.
   */
  private async getRemoteSizeForFastTransfer(
    sftp: SFTPWrapper,
    remotePath: string,
    timeoutMs: number,
    key: string,
  ): Promise<number | undefined> {
    let stats: Stats;
    try {
      stats = await this.withTimeout(
        this.statRemote(sftp, remotePath),
        timeoutMs,
        () => this.invalidateConnection(key),
        `SFTP stat timed out after ${timeoutMs}ms`,
      );
    } catch (error) {
      // A timeout already tore the connection down, so it has to surface.
      if (error instanceof ToolError) {
        throw error;
      }
      return undefined;
    }

    return stats.isFile() && stats.size >= SFTP_FAST_TRANSFER_MIN_BYTES
      ? stats.size
      : undefined;
  }

  private async getLocalSizeForFastTransfer(
    localPath: string,
  ): Promise<number | undefined> {
    try {
      const stats = await fs.promises.stat(localPath);
      return stats.isFile() && stats.size >= SFTP_FAST_TRANSFER_MIN_BYTES
        ? stats.size
        : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * fastGet transfers exactly the byte count the remote file had when it
   * started, so data appended while it ran would be dropped. The streaming path
   * reads until EOF and would have picked that tail up, so fetch it here to
   * keep both paths equivalent for files that are still being written.
   */
  private async appendDownloadTail(
    sftp: SFTPWrapper,
    remotePath: string,
    tempLocalPath: string,
    timeoutMs: number,
    key: string,
  ): Promise<void> {
    const downloadedBytes = (await fs.promises.stat(tempLocalPath)).size;
    const stats = await this.withTimeout(
      this.statRemote(sftp, remotePath),
      timeoutMs,
      () => this.invalidateConnection(key),
      `SFTP stat timed out after ${timeoutMs}ms`,
    );

    if (stats.size <= downloadedBytes) {
      return;
    }

    await this.withTimeout(
      pipeline(
        sftp.createReadStream(remotePath, { start: downloadedBytes }),
        fs.createWriteStream(tempLocalPath, { flags: "a" }),
      ),
      timeoutMs,
      () => this.invalidateConnection(key),
      `SFTP download timed out after ${timeoutMs}ms`,
    );
  }

  /**
   * Upload counterpart of appendDownloadTail. The local stat is free, so the
   * remote round trip only happens when the local file actually grew.
   */
  private async appendUploadTail(
    sftp: SFTPWrapper,
    localPath: string,
    remotePath: string,
    sizeBeforeTransfer: number,
    timeoutMs: number,
    key: string,
  ): Promise<void> {
    const currentLocalSize = (await fs.promises.stat(localPath)).size;
    if (currentLocalSize <= sizeBeforeTransfer) {
      return;
    }

    const stats = await this.withTimeout(
      this.statRemote(sftp, remotePath),
      timeoutMs,
      () => this.invalidateConnection(key),
      `SFTP stat timed out after ${timeoutMs}ms`,
    );

    if (stats.size >= currentLocalSize) {
      return;
    }

    await this.withTimeout(
      pipeline(
        fs.createReadStream(localPath, { start: stats.size }),
        sftp.createWriteStream(remotePath, { flags: "a" }),
      ),
      timeoutMs,
      () => this.invalidateConnection(key),
      `SFTP upload timed out after ${timeoutMs}ms`,
    );
  }

  private closeSftp(sftp: SFTPWrapper): void {
    const state = this.sftpOwners.get(sftp);
    if (state) {
      state.busy--;
      this.sftpOwners.delete(sftp);
    }
    try {
      sftp.end();
    } catch {
      // Ignore cleanup errors after transfer completion.
    }
  }

  private withTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    onTimeout: () => void,
    message: string,
  ): Promise<T> {
    let timeoutId: NodeJS.Timeout;
    return new Promise<T>((resolve, reject) => {
      timeoutId = setTimeout(() => {
        try {
          onTimeout();
        } catch {
          // Ignore cleanup errors while rejecting a timed out operation.
        }
        reject(new ToolError("OPERATION_TIMEOUT", message, true));
      }, timeoutMs);

      promise.then(
        (value) => {
          clearTimeout(timeoutId);
          resolve(value);
        },
        (error) => {
          clearTimeout(timeoutId);
          reject(error);
        },
      );
    });
  }

  private errorPathMatches(error: unknown, localPath: string): boolean {
    const errorPath = (error as NodeJS.ErrnoException).path;
    return typeof errorPath === "string" && path.resolve(errorPath) === localPath;
  }

  private async unlinkIfExists(localPath: string): Promise<void> {
    try {
      await fs.promises.unlink(localPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        Logger.log(
          `Failed to remove partial local file ${localPath}: ${(error as Error).message}`,
          "error",
        );
      }
    }
  }

  /**
   * Disconnect SSH connection
   */
  public disconnect(): void {
    for (const timeoutId of this.pendingStatusCollections.values()) {
      clearTimeout(timeoutId);
    }
    this.pendingStatusCollections.clear();

    for (const [key] of this.clients) {
      this.cleanupShellState(key, true);
    }

    if (this.clients.size > 0) {
      for (const client of this.clients.values()) {
        client.end();
      }
      this.clients.clear();
    }

    this.connected.clear();
    this.statusCache.clear();
    this.pendingConnections.clear();
    this.commandWhitelistRegexes.clear();
    this.commandBlacklistRegexes.clear();
    this.shellStreams.clear();
    this.shellReady.clear();
    this.shellQueues.clear();
    this.shellBuffers.clear();
    this.shellDecoders.clear();
  }

  /**
   * Get basic information of all configured servers
   */
  public getAllServerInfos(): Array<{
    name: string;
    host: string;
    port: number;
    username: string;
    connected: boolean;
    status?: ServerStatus;
  }> {
    return Object.keys(this.configs).map((key) => {
      const config = this.configs[key];
      const status = this.statusCache.get(key);
      return {
        name: key,
        host: config.host,
        port: config.port,
        username: config.username,
        connected: this.connected.get(key) === true,
        status: status,
      };
    });
  }

  private createClient(): Client {
    const { Client } = require("ssh2") as typeof import("ssh2");
    return new Client();
  }

  private async ensureConnected(name?: string): Promise<Client> {
    const key = name || this.defaultName;
    if (!this.hasUsableConnection(key)) {
      await this.connect(key);
    }

    const client = this.clients.get(key);
    if (!client) {
      throw new Error(`SSH client for '${key}' not initialized`);
    }
    return client;
  }

  private hasUsableConnection(key: string): boolean {
    const client = this.clients.get(key);
    if (!client || this.connected.get(key) !== true) {
      return false;
    }

    const config = this.getConfig(key);
    if (this.getTransportMode(config) === "shell") {
      return (
        this.shellReady.get(key) === true && this.shellStreams.has(key)
      );
    }

    return true;
  }

  private getTransportMode(config: SSHConfig): "exec" | "shell" {
    return config.transportMode || "exec";
  }

  private getShellReadyTimeoutMs(config: SSHConfig): number {
    return config.shellReadyTimeoutMs || 10000;
  }

  private getShellCommandTimeoutMs(config: SSHConfig): number {
    return config.shellCommandTimeoutMs || DEFAULT_COMMAND_TIMEOUT_MS;
  }

  private getCommandTimeoutMs(config: SSHConfig): number {
    return config.commandTimeoutMs || DEFAULT_COMMAND_TIMEOUT_MS;
  }

  private getConnectionTimeoutMs(config: SSHConfig): number {
    return config.connectionTimeoutMs || DEFAULT_CONNECTION_TIMEOUT_MS;
  }

  private getSftpTimeoutMs(config: SSHConfig): number {
    return config.sftpTimeoutMs || DEFAULT_SFTP_TIMEOUT_MS;
  }

  private getMaxOutputBytes(config: SSHConfig): number {
    const configured = config.maxOutputBytes;
    if (configured === undefined) {
      return DEFAULT_MAX_OUTPUT_BYTES;
    }
    if (!Number.isSafeInteger(configured) || configured < 0) {
      throw new ToolError(
        "COMMAND_VALIDATION_FAILED",
        `maxOutputBytes must be a non-negative integer, got: ${String(configured)}`,
        false,
      );
    }
    return configured;
  }

  private async createSocksProxySocket(
    proxyUrl: URL,
    config: SSHConfig,
  ): Promise<Duplex> {
    const { SocksClient } = require("socks") as typeof import("socks");
    const proxyHost = normalizeUrlHostname(proxyUrl.hostname);
    const proxyPort = parseProxyPort(proxyUrl);
    if (!proxyHost) {
      throw new Error("Proxy URL must include a host");
    }

    const proxy: {
      host: string;
      port: number;
      type: 5;
      userId?: string;
      password?: string;
    } = {
      host: proxyHost,
      port: proxyPort,
      type: 5,
    };

    if (proxyUrl.username) {
      proxy.userId = decodeURIComponent(proxyUrl.username);
    }
    if (proxyUrl.password) {
      proxy.password = decodeURIComponent(proxyUrl.password);
    }

    const { socket } = await SocksClient.createConnection({
      proxy,
      command: "connect",
      destination: {
        host: config.host,
        port: config.port,
      },
      timeout: this.getConnectionTimeoutMs(config),
    });
    return socket;
  }

  private createHttpProxySocket(
    proxyUrl: URL,
    config: SSHConfig,
  ): Promise<Duplex> {
    const isTlsProxy = proxyUrl.protocol === "https:";
    const proxyHost = normalizeUrlHostname(proxyUrl.hostname);
    const proxyPort = parseProxyPort(proxyUrl, isTlsProxy ? 443 : 80);
    if (!proxyHost) {
      throw new Error("Proxy URL must include a host");
    }

    const destination = formatHostPort(config.host, config.port);
    const headers: Record<string, string> = { Host: destination };
    if (proxyUrl.username || proxyUrl.password) {
      const username = decodeURIComponent(proxyUrl.username);
      const password = decodeURIComponent(proxyUrl.password);
      headers["Proxy-Authorization"] = `Basic ${Buffer.from(
        `${username}:${password}`,
      ).toString("base64")}`;
    }

    return new Promise<Duplex>((resolve, reject) => {
      const options = {
        method: "CONNECT",
        hostname: proxyHost,
        port: proxyPort,
        path: destination,
        headers,
      };
      const proxyRequest = isTlsProxy
        ? (require("node:https") as typeof import("node:https")).request(options)
        : (require("node:http") as typeof import("node:http")).request(options);

      proxyRequest.once("connect", (response, socket, head) => {
        proxyRequest.setTimeout(0);
        if (response.statusCode !== 200) {
          socket.destroy();
          reject(
            new Error(
              `HTTP proxy CONNECT failed with status ${response.statusCode ?? "unknown"}`,
            ),
          );
          return;
        }
        if (head.length > 0) {
          socket.unshift(head);
        }
        resolve(socket);
      });
      proxyRequest.once("error", reject);
      proxyRequest.setTimeout(this.getConnectionTimeoutMs(config), () => {
        proxyRequest.destroy(new Error("HTTP proxy CONNECT timed out"));
      });
      proxyRequest.end();
    });
  }

  private async createProxySocket(
    proxyUrl: URL,
    config: SSHConfig,
  ): Promise<Duplex> {
    switch (proxyUrl.protocol) {
      case "socks:":
      case "socks5:":
        return this.createSocksProxySocket(proxyUrl, config);
      case "http:":
      case "https:":
        return this.createHttpProxySocket(proxyUrl, config);
      default:
        throw new Error(
          `Unsupported proxy protocol '${proxyUrl.protocol}'. Use socks://, socks5://, http://, or https://`,
        );
    }
  }

  private async buildClientConfig(
    key: string,
    config: SSHConfig,
  ): Promise<SshClientConfig> {
    const sshConfig: SshClientConfig = {
      hostVerifier: hostVerifier(config),
      host: config.host,
      port: config.port,
      username: config.username,
      readyTimeout: this.getConnectionTimeoutMs(config),
      timeout: this.getConnectionTimeoutMs(config),
      keepaliveInterval:
        config.keepaliveIntervalMs || DEFAULT_KEEPALIVE_INTERVAL_MS,
      keepaliveCountMax:
        config.keepaliveCountMax || DEFAULT_KEEPALIVE_COUNT_MAX,
    };
    if (config.forwardAgent === true) {
      const socket = config.agent || findDefaultAgent();
      if (!socket) throw new ToolError("SSH_AUTHENTICATION_MISSING", "ForwardAgent requires an SSH agent");
      sshConfig.agent = socket;
      sshConfig.agentForward = true;
      // 只做转发时，避免 ssh2 将本地 Agent 也用作登录凭据。
      if (!config.agent && !config.tryKeyboard) {
        sshConfig.authHandler = ["none", config.privateKey ? "publickey" : "password"];
      }
    }
    if (config.algorithms) {
      sshConfig.algorithms = config.algorithms;
    }

    if (config.proxy && config.socksProxy) {
      throw new ToolError(
        "SSH_CONNECTION_FAILED",
        `Proxy configuration for [${key}] cannot use both 'proxy' and 'socksProxy'`,
        false,
      );
    }

    const proxyValue = config.proxy || config.socksProxy;
    if (proxyValue) {
      try {
        const proxyUrl = new URL(proxyValue);
        if (
          config.socksProxy &&
          proxyUrl.protocol !== "socks:" &&
          proxyUrl.protocol !== "socks5:"
        ) {
          throw new Error(
            "The legacy 'socksProxy' option only supports socks:// or socks5:// URLs; use 'proxy' for HTTP or HTTPS proxies",
          );
        }
        Logger.log(
          `Using proxy for [${key}]: ${redactProxyUrl(proxyUrl)}`,
          "info",
        );
        sshConfig.sock = await this.createProxySocket(proxyUrl, config);
        Logger.log(
          `SSH config object with proxy: ${JSON.stringify(
            sshConfig,
            (field, value) => (field === "sock" ? "[Socket object]" : value),
          )}`,
          "info",
        );
      } catch (error) {
        throw new ToolError(
          "SSH_CONNECTION_FAILED",
          `Failed to create proxy connection for [${key}]: ${
            (error as Error).message
          }`,
          true,
        );
      }
    }

    // Enable keyboard-interactive authentication for 2FA/MFA
    if (config.tryKeyboard) {
      sshConfig.tryKeyboard = true;

      // Build ordered preference of methods this connection supports.
      const authMethods: SshAuthMethod[] = [];
      if (config.privateKey) {
        authMethods.push("publickey");
      }
      if (config.agent) {
        authMethods.push("agent");
      }
      if (config.password) {
        authMethods.push("password");
      }
      authMethods.push("keyboard-interactive");

      const triedMethods: SshAuthMethod[] = [];
      const maxAuthAttempts = authMethods.length;

      sshConfig.authHandler = (
        methodsLeft: string[] | null,
        partialSuccess: boolean | null,
        callback: (nextAuth: SshAuthMethod | false) => void,
      ) => {
        // Prevent infinite retry loops.
        if (triedMethods.length >= maxAuthAttempts) {
          Logger.log(
            `[${key}] Authentication failed after trying [${triedMethods.join(", ")}]`,
            "error",
          );
          return callback(false);
        }

        // Pick the next preferred method that hasn't been attempted yet
        // (and is still allowed by the server if methodsLeft is provided).
        const candidates =
          methodsLeft !== null
            ? authMethods.filter((m) =>
                isAuthMethodAllowedByServer(m, methodsLeft),
              )
            : authMethods;

        const nextMethod = candidates.find(
          (m) => !triedMethods.includes(m),
        );

        if (!nextMethod) {
          Logger.log(
            `[${key}] All supported auth methods exhausted`,
            "error",
          );
          return callback(false);
        }

        triedMethods.push(nextMethod);
        Logger.log(
          `[${key}] Trying auth method: ${nextMethod} (${triedMethods.length}/${maxAuthAttempts})`,
          "info",
        );
        return callback(nextMethod);
      };

      // Handle keyboard-interactive prompts (for 2FA codes)
      sshConfig.keyboard = (
        name: string,
        instructions: string,
        instructionsLang: string,
        prompts: Prompt[],
        finish: (responses: string[]) => void,
      ) => {
        Logger.log(
          `[${key}] Keyboard-interactive authentication requested`,
          "info",
        );
        Logger.log(`[${key}] Name: ${name}`, "debug");
        Logger.log(`[${key}] Instructions: ${instructions}`, "debug");
        Logger.log(`[${key}] Prompts: ${JSON.stringify(prompts)}`, "debug");

        const otpCode = process.env.SSH_MCP_2FA_CODE;
        const responses: string[] = [];
        for (const prompt of prompts) {
          if (config.password && isPasswordPrompt(prompt.prompt)) {
            // For password prompts, use the configured password
            responses.push(config.password);
            Logger.log(
              `[${key}] Responding to password prompt: ${prompt.prompt}`,
              "debug",
            );
          } else if (otpCode) {
            // For 2FA/verification code prompts, use SSH_MCP_2FA_CODE if provided
            responses.push(otpCode);
            Logger.log(
              `[${key}] Responding to non-password prompt with SSH_MCP_2FA_CODE: ${prompt.prompt}`,
              "info",
            );
          } else if (config.password && prompts.length === 1 && !prompt.echo) {
            // Single non-echoing prompt without "password" label:
            // treat as password prompt (common on embedded devices)
            responses.push(config.password);
            Logger.log(
              `[${key}] Responding to single non-echo prompt (assumed password): ${prompt.prompt}`,
              "debug",
            );
          } else {
            // No code available — empty response will fail the auth attempt;
            // set SSH_MCP_2FA_CODE before connecting to enable 2FA/MFA.
            responses.push("");
            Logger.log(
              `[${key}] Empty response for prompt (set SSH_MCP_2FA_CODE to satisfy 2FA): ${prompt.prompt}`,
              "info",
            );
          }
        }

        finish(responses);
      };
    }

    if (config.agent) {
      sshConfig.agent = config.agent;
      Logger.log(
        `Using SSH agent authentication for [${key}]: ${config.agent}`,
        "info",
      );
      if (!config.tryKeyboard) {
        return sshConfig;
      }
    }

    if (config.privateKey) {
      try {
        sshConfig.privateKey = fs.readFileSync(config.privateKey, "utf8");
        if (config.passphrase) {
          sshConfig.passphrase = config.passphrase;
        }
        Logger.log(
          `Using SSH private key authentication for [${key}]`,
          "info",
        );
        if (!config.tryKeyboard) {
          return sshConfig;
        }
      } catch (error) {
        throw new ToolError(
          "LOCAL_FILE_READ_FAILED",
          `Failed to read private key file for [${key}]: ${
            (error as Error).message
          }`,
          false,
        );
      }
    }

    if (config.password) {
      sshConfig.password = config.password;
      Logger.log(`Using password authentication for [${key}]`, "info");
      if (!config.tryKeyboard) {
        return sshConfig;
      }
    }

    if (!config.agent && !config.privateKey && !config.password && !config.tryKeyboard) {
      throw new ToolError(
        "SSH_AUTHENTICATION_MISSING",
        `No valid authentication method provided for [${key}] (agent, password, private key, or tryKeyboard)`,
        false,
      );
    }

    return sshConfig;
  }

  private scheduleStatusCollection(key: string): void {
    const existingStatusCollection = this.pendingStatusCollections.get(key);
    if (existingStatusCollection) {
      clearTimeout(existingStatusCollection);
    }

    const timeoutId = setTimeout(() => {
      this.pendingStatusCollections.delete(key);
      void this.collectStatusForConnection(key);
    }, 1000);

    this.pendingStatusCollections.set(key, timeoutId);
  }

  private async collectStatusForConnection(key: string): Promise<void> {
    try {
      const status = await collectSystemStatus(
        (command, connectionName) =>
          this.runCommandInternal(command, undefined, connectionName, {
            prevalidatedInternalCommand: true,
            statusProbe: true,
          }),
        key,
        (command, connectionName) =>
          this.validateCommand(command, connectionName).isAllowed,
      );
      this.statusCache.set(key, status);
      Logger.log(`System status collected for [${key}]`, "info");
    } catch (error) {
      Logger.log(
        `Failed to collect system status for [${key}]: ${(error as Error).message}`,
        "error",
      );
      this.statusCache.set(key, {
        reachable: true,
        lastUpdated: new Date().toISOString(),
      });
    }
  }

  private compilePatterns(
    patterns: string[] | undefined,
    connectionName: string,
    kind: "whitelist" | "blacklist",
  ): RegExp[] {
    if (!patterns || patterns.length === 0) {
      return [];
    }

    return patterns.map((pattern) => {
      try {
        return new RegExp(pattern);
      } catch (error) {
        throw new Error(
          `Invalid ${kind} pattern for '${connectionName}': ${pattern} (${(error as Error).message})`,
        );
      }
    });
  }

  private validateCommand(
    command: string,
    name?: string,
  ): { isAllowed: boolean; reason?: string } {
    const key = name || this.defaultName;
    const whitelistRegexes = this.commandWhitelistRegexes.get(key) || [];
    if (whitelistRegexes.length > 0) {
      if (!SIMPLE_WHITELIST_COMMAND.test(command)) {
        return {
          isAllowed: false,
          reason:
            "Whitelist requires a simple command with literal arguments; shell control syntax or unsupported characters are forbidden",
        };
      }

      const matchesWhitelist = whitelistRegexes.some((regex) => {
        const match = regex.exec(command);
        return match?.index === 0 && match[0] === command;
      });
      if (!matchesWhitelist) {
        return {
          isAllowed: false,
          reason: "Command not in whitelist, execution forbidden",
        };
      }
    }

    const blacklistRegexes = this.commandBlacklistRegexes.get(key) || [];
    if (blacklistRegexes.length > 0) {
      const matchesBlacklist = blacklistRegexes.some((regex) =>
        regex.test(command),
      );
      if (matchesBlacklist) {
        return {
          isAllowed: false,
          reason: "Command matches blacklist, execution forbidden",
        };
      }
    }

    return {
      isAllowed: true,
    };
  }

  private formatCommandFailure(
    stdout: string,
    stderr: string,
    exitCode?: number,
    exitSignal?: string,
  ): string {
    const outputSections: string[] = [];

    if (stdout) {
      outputSections.push(stdout);
    }

    if (stderr) {
      outputSections.push(`[stderr]\n${stderr}`);
    }

    if (exitCode !== undefined) {
      outputSections.push(`[exit code] ${exitCode}`);
    }

    if (exitSignal) {
      outputSections.push(`[signal] ${exitSignal}`);
    }

    return outputSections.join("\n");
  }

  /**
   * Format the output of a command that finished successfully.
   *
   * stderr is kept instead of being dropped: with `pty: false` a successful
   * command's stderr is delivered on a separate channel, and discarding it
   * silently loses warnings and progress output written there by tools such as
   * git, docker and npm. With the default `pty: true` the remote end merges
   * stderr into stdout, so `stderr` is empty here and the output is unchanged.
   */
  private formatCommandSuccess(stdout: string, stderr: string): string {
    if (!stderr) {
      return stdout;
    }

    return [stdout, `[stderr]\n${stderr}`].filter(Boolean).join("\n");
  }

  /**
   * Start a command detached on the remote host. The user's command goes
   * through the connection's whitelist/blacklist exactly like execute-command;
   * only the fixed wrapper script is exempt.
   */
  public async jobStart(
    cmdString: string,
    directory?: string,
    name?: string,
  ): Promise<{ jobId: string; message: string }> {
    const validation = this.validateCommand(cmdString, name);
    if (!validation.isAllowed) {
      throw new ToolError(
        "COMMAND_VALIDATION_FAILED",
        `Command validation failed: ${validation.reason}`,
        false,
      );
    }
    const jobId = generateJobId();
    const message = await this.runJobScript(
      buildJobStartScript(jobId, cmdString, directory),
      name,
    );
    return { jobId, message };
  }

  public async jobStatus(
    jobId: string,
    options: { offset?: number; tailBytes?: number; maxBytes?: number },
    name?: string,
  ): Promise<string> {
    this.assertJobId(jobId);
    const maxBytes = options.maxBytes ?? DEFAULT_JOB_OUTPUT_BYTES;
    return this.runJobScript(
      buildJobStatusScript(jobId, {
        offset: options.offset,
        tailBytes: options.tailBytes ?? 8192,
        maxBytes,
      }),
      name,
    );
  }

  public async jobKill(jobId: string, name?: string): Promise<string> {
    this.assertJobId(jobId);
    return this.runJobScript(buildJobKillScript(jobId), name, 30000);
  }

  public async jobList(limit: number, name?: string): Promise<string> {
    return this.runJobScript(buildJobListScript(limit), name);
  }

  private assertJobId(jobId: string): void {
    try {
      assertValidJobId(jobId);
    } catch (error) {
      throw new ToolError("UNKNOWN_ERROR", (error as Error).message, false);
    }
  }

  private runJobScript(
    script: string,
    name?: string,
    timeout: number = 20000,
  ): Promise<string> {
    return this.runCommandInternal(script, undefined, name, {
      timeout,
      prevalidatedInternalCommand: true,
    });
  }

  private async runCommandInternal(
    cmdString: string,
    directory?: string,
    name?: string,
    options: RunCommandOptions = {},
  ): Promise<string> {
    if (!options.prevalidatedInternalCommand) {
      const validationResult = this.validateCommand(cmdString, name);
      if (!validationResult.isAllowed) {
        throw new ToolError(
          "COMMAND_VALIDATION_FAILED",
          `Command validation failed: ${validationResult.reason}`,
          false,
        );
      }
    }

    const key = name || this.defaultName;
    const config = this.getConfig(name);
    const transportMode = this.getTransportMode(config);
    const timeout =
      options.timeout ??
      (transportMode === "shell"
        ? this.getShellCommandTimeoutMs(config)
        : this.getCommandTimeoutMs(config));
    const sudo = options.prevalidatedInternalCommand ? undefined : prepareSudo(config, cmdString, directory);
    const connectionTimeoutMs = this.getConnectionTimeoutMs(config);
    const client = await this.withTimeout(
      this.ensureConnected(name),
      connectionTimeoutMs,
      () => this.invalidateConnection(key),
      `SSH connection [${key}] timed out after ${connectionTimeoutMs}ms`,
    );

    if (transportMode === "shell") {
      return this.runShellCommand(cmdString, directory, name, timeout);
    }

    return this.withChannelRecovery(
      key,
      client,
      (current) => this.runExecCommand(current, config, cmdString, directory, timeout, key, sudo),
      !options.statusProbe,
    );
  }

  private channelState(client: Client): ChannelState {
    let state = this.channelStates.get(client);
    if (!state) {
      state = { failed: false, busy: 0 };
      this.channelStates.set(client, state);
    }
    return state;
  }

  private async withChannelRecovery<T>(
    key: string,
    client: Client,
    run: (client: Client) => Promise<T>,
    allowReconnect = true,
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const state = this.channelState(client);
      state.busy++;
      try {
        return await run(client);
      } catch (error) {
        if (!(error instanceof ChannelOpenError) || this.clients.get(key) !== client) {
          throw error;
        }

        // A single refusal may be a transient session limit. Keep other
        // commands and transfers on this connection alive.
        const repeated = state.failed;
        state.failed = true;
        if (!repeated || state.busy > 1) throw error;

        this.invalidateConnection(key, client);
        // 重连会安排下一次状态采集，探针自身重连会导致持续拒绝时无限循环。
        if (!allowReconnect || attempt > 0 || !error.retriable) throw error;
        client = await this.ensureConnected(key);
      } finally {
        state.busy--;
      }
    }
  }

  private runExecCommand(
    client: Client,
    config: SSHConfig,
    cmdString: string,
    directory: string | undefined,
    timeout: number,
    key: string,
    sudo?: ReturnType<typeof prepareSudo>,
  ): Promise<string> {
    let commandToRun = directory
      ? `cd -- ${shellQuote(directory)} && ${cmdString}`
      : cmdString;

    if (config.commandTemplate) {
      commandToRun = applyCommandTemplate(config.commandTemplate, commandToRun);
    }

    const maxOutputBytes = this.getMaxOutputBytes(config);

    return new Promise<string>((resolve, reject) => {
      let openTimeoutId: NodeJS.Timeout | undefined;
      let commandTimeoutId: NodeJS.Timeout | undefined;
      let settled = false;

      const cleanup = () => {
        if (openTimeoutId) {
          clearTimeout(openTimeoutId);
        }
        if (commandTimeoutId) {
          clearTimeout(commandTimeoutId);
        }
      };

      client.exec(
        sudo?.command ?? commandToRun,
        { pty: sudo ? false : (config.pty ?? true) },
        (err: Error | undefined, stream: ClientChannel) => {
          if (openTimeoutId) {
            clearTimeout(openTimeoutId);
            openTimeoutId = undefined;
          }

          if (settled) {
            try {
              stream?.close();
            } catch {
              // Ignore late stream cleanup errors after timeout.
            }
            return;
          }

          if (err) {
            cleanup();
            settled = true;
            reject(
              new ChannelOpenError(
                "COMMAND_EXECUTION_ERROR",
                `Command execution error: ${err.message}`,
                execWasNotSent(err),
              ),
            );
            return;
          }

          this.channelState(client).failed = false;
          let data = "";
          let errorData = "";
          let passwordSent = false;
          const safeOutput = (text: string) => sudo
            ? text.replaceAll(sudo.prompt, "").replaceAll(sudo.password, "******")
            : text;
          let exitCode: number | undefined;
          let exitSignal: string | undefined;
          let capturedBytes = 0;
          // Decoding each chunk on its own corrupts any multi-byte character
          // that happens to be split across a chunk boundary.
          const stdoutDecoder = new StringDecoder("utf8");
          const stderrDecoder = new StringDecoder("utf8");

          // Without a cap a single command (`cat` on a huge file, an unbounded
          // `journalctl`, ...) can buffer unbounded output in memory until the
          // command timeout fires. Stop capturing and close the channel instead.
          const appendChunk = (chunk: Buffer, isStderr: boolean) => {
            if (settled) {
              return;
            }

            if (
              maxOutputBytes > 0 &&
              capturedBytes + chunk.length > maxOutputBytes
            ) {
              const remaining = maxOutputBytes - capturedBytes;
              if (remaining > 0) {
                const partial = chunk.subarray(0, remaining);
                if (isStderr) {
                  errorData += stderrDecoder.write(partial);
                } else {
                  data += stdoutDecoder.write(partial);
                }
              }
              capturedBytes = maxOutputBytes;
              cleanup();
              settled = true;
              try {
                stream.close();
              } catch {
                // Ignore close errors while aborting an oversized command.
              }
              const stdout = safeOutput(data).trimEnd();
              const stderr = safeOutput(errorData).trimEnd();
              reject(
                new ToolError(
                  "OUTPUT_LIMIT_EXCEEDED",
                  [
                    this.formatCommandSuccess(stdout, stderr),
                    `[truncated] Output exceeded maxOutputBytes=${maxOutputBytes}; the command was aborted.`,
                  ]
                    .filter(Boolean)
                    .join("\n"),
                  false,
                ),
              );
              return;
            }

            capturedBytes += chunk.length;
            if (isStderr) {
              errorData += stderrDecoder.write(chunk);
              // 仅对本次 sudo 的随机提示应答一次。免密执行时不写入密码。
              if (sudo && !passwordSent && errorData.endsWith(sudo.prompt)) {
                passwordSent = true;
                stream.end(sudo.password + "\n");
              }
            } else {
              data += stdoutDecoder.write(chunk);
            }
          };

          stream.on("data", (chunk: Buffer) => appendChunk(chunk, false));
          stream.stderr.on("data", (chunk: Buffer) => appendChunk(chunk, true));

          stream.on(
            "exit",
            (code: number | undefined, signal: string | undefined) => {
              exitCode = code;
              exitSignal = signal;
            },
          );

          stream.on("close", (code?: number, signal?: string) => {
            cleanup();
            if (settled) {
              return;
            }
            settled = true;

            if (exitCode === undefined) {
              exitCode = code;
            }

            if (!exitSignal && signal) {
              exitSignal = signal;
            }

            // Flush any trailing incomplete multi-byte sequence.
            const stdout = safeOutput((data + stdoutDecoder.end())).trimEnd();
            const stderr = safeOutput((errorData + stderrDecoder.end())).trimEnd();

            const hasNonZeroExitCode =
              exitCode !== undefined && exitCode !== 0;
            const hasExitSignal =
              exitSignal !== undefined && exitSignal !== "";

            if (hasNonZeroExitCode || hasExitSignal) {
              reject(
                new ToolError(
                  "COMMAND_EXECUTION_ERROR",
                  this.formatCommandFailure(
                    stdout,
                    stderr,
                    exitCode,
                    exitSignal,
                  ) ||
                    (hasExitSignal
                      ? `Command terminated by signal ${exitSignal}${
                          exitCode !== undefined ? ` (exit code ${exitCode})` : ""
                        }`
                      : `Command failed with exit code ${exitCode}`),
                  false,
                  true,
                ),
              );
              return;
            }

            resolve(this.formatCommandSuccess(stdout, stderr));
          });

          stream.on("error", (streamError: Error) => {
            cleanup();
            settled = true;
            reject(
              new ToolError(
                "COMMAND_EXECUTION_ERROR",
                `Stream error: ${streamError.message}`,
                true,
              ),
            );
          });

          commandTimeoutId = setTimeout(() => {
            if (settled) {
              return;
            }
            // Settle before touching the channel: a channel that emits "close"
            // synchronously must not turn the timeout into an empty success.
            settled = true;
            const stdout = safeOutput(data).trimEnd();
            const stderr = safeOutput(errorData).trimEnd();

            try {
              stream.close();
            } catch {
              // Ignore stream close errors during timeout handling.
            }

            reject(
              new ToolError(
                "COMMAND_TIMEOUT",
                [
                  this.formatCommandFailure(stdout, stderr),
                  `[timeout] Command timed out after ${timeout}ms`,
                ]
                  .filter(Boolean)
                  .join("\n"),
                true,
              ),
            );
          }, timeout);
        },
      );

      // ssh2 can call back synchronously, before the open timer is armed.
      if (settled || commandTimeoutId) return;
      openTimeoutId = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.invalidateConnection(key, client);
          reject(
            new ToolError(
              "COMMAND_TIMEOUT",
              `[timeout] Command channel did not open within ${timeout}ms`,
              true,
            ),
          );
        }
      }, timeout);
    });
  }

  private async initializeShellSession(
    client: Client,
    key: string,
    config: SSHConfig,
  ): Promise<void> {
    const stream = await new Promise<ClientChannel>((resolve, reject) => {
      client.shell(
        { term: "xterm" },
        (err: Error | undefined, channel: ClientChannel) => {
          if (err) {
            reject(
              new ToolError(
                "SSH_CONNECTION_FAILED",
                `Failed to initialize shell transport for [${key}]: ${err.message}`,
                true,
              ),
            );
            return;
          }
          resolve(channel);
        },
      );
    });

    this.shellStreams.set(key, stream);
    this.shellReady.set(key, false);
    this.shellQueues.set(key, Promise.resolve());
    this.shellBuffers.set(key, "");
    this.shellDecoders.set(key, new StringDecoder("utf8"));

    const readyId = this.generateMarkerId("ready");
    const readyMarker = `__MCP_READY__${readyId}__`;

    try {
      if (config.shellMenu?.length) {
        await runMenu(stream, config.shellMenu, this.getShellReadyTimeoutMs(config));
      }
      await this.waitForShellReady(
        key,
        stream,
        readyMarker,
        this.getShellReadyTimeoutMs(config),
      );
      await this.configureShellSession(key, stream, config);
      this.shellReady.set(key, true);
      this.attachShellLifecycleListeners(key, stream);
    } catch (error) {
      this.cleanupShellState(key, true);
      throw new ToolError(
        "SSH_CONNECTION_FAILED",
        `Shell transport initialization failed for [${key}]: ${
          (error as Error).message
        }`,
        true,
      );
    }
  }

  private waitForShellReady(
    key: string,
    stream: ClientChannel,
    readyMarker: string,
    timeout: number,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let timeoutId: NodeJS.Timeout;
      let probeIntervalId: NodeJS.Timeout;
      // Escape the marker in the probe payload so the command text does not
      // contain the literal marker string.  When the PTY echoes the probe
      // command back (echo is still on during the first probe), the echo no
      // longer matches readyMarker, so resolveIfReady only fires once the
      // printf actually executes and emits the literal marker.  Without this,
      // waitForShellReady resolves on the echoed command line, before the
      // probed command has run — which is fatal when the probed command is
      // `stty -echo` in configureShellSession: the next real command would be
      // sent before echo is disabled and would itself be echoed, leaving
      // extractShellCommandResult matching markers inside the echoed script.
      const escapedMarker = readyMarker
        .replace(/\\/g, "\\\\")
        .replace(/_/g, "\\137");
      const payload = `printf '${escapedMarker}\\n'\n`;

      const cleanup = () => {
        if (timeoutId) {
          clearTimeout(timeoutId);
        }
        if (probeIntervalId) {
          clearInterval(probeIntervalId);
        }
        stream.off("data", onData);
        stream.off("close", onClose);
        stream.off("error", onError);
      };

      const resolveIfReady = () => {
        const buffer = this.shellBuffers.get(key) || "";
        const markerIndex = buffer.indexOf(readyMarker);
        if (markerIndex === -1) {
          return;
        }

        const lineEndIndex = buffer.indexOf("\n", markerIndex);
        if (lineEndIndex === -1) {
          return;
        }

        if (!settled) {
          settled = true;
          this.shellBuffers.set(key, buffer.slice(lineEndIndex + 1));
          cleanup();
          resolve();
        }
      };

      const onData = (chunk: Buffer) => {
        this.appendShellBuffer(key, chunk);
        resolveIfReady();
      };

      const onClose = () => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(new Error("Shell channel closed before ready probe completed"));
      };

      const onError = (error: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(error);
      };

      stream.on("data", onData);
      stream.on("close", onClose);
      stream.on("error", onError);

      timeoutId = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(
          new Error(`Timed out waiting for shell ready marker after ${timeout}ms`),
        );
      }, timeout);

      stream.write(payload);
      probeIntervalId = setInterval(() => {
        if (!settled) {
          stream.write(payload);
        }
      }, 1000);
      resolveIfReady();
    });
  }

  private attachShellLifecycleListeners(
    key: string,
    stream: ClientChannel,
  ): void {
    const handleUnavailable = (reason: string) => {
      if (this.shellStreams.get(key) !== stream) {
        return;
      }

      Logger.log(`Shell channel [${key}] unavailable: ${reason}`, "error");
      this.invalidateConnection(key);
    };

    stream.on("close", () => handleUnavailable("closed"));
    stream.on("error", (error: Error) =>
      handleUnavailable(`error: ${error.message}`),
    );
  }

  private async configureShellSession(
    key: string,
    stream: ClientChannel,
    config: SSHConfig,
  ): Promise<void> {
    // Send `export PS1=''` and `stty -echo` first.  The verification probe
    // (printf, emitted by waitForShellReady below with an escaped marker)
    // follows them in the same shell input stream, so by the time the
    // probe's literal marker is emitted, stty has executed and terminal echo
    // is off.  We must NOT write our own `printf '${marker}'` here: that
    // payload contains the literal marker, so when echo is still on it would
    // be echoed back and waitForShellReady would resolve prematurely, before
    // stty runs — leaving the next real command echoed.
    stream.write("export PS1=''\n");
    stream.write("stty -echo >/dev/null 2>&1 || true\n");

    const verifyId = this.generateMarkerId("stty");
    const verifyMarker = `__MCP_CONFIGURE__${verifyId}__`;
    await this.waitForShellReady(
      key,
      stream,
      verifyMarker,
      this.getShellReadyTimeoutMs(config),
    );
  }

  private runShellCommand(
    cmdString: string,
    directory: string | undefined,
    name: string | undefined,
    timeout: number,
  ): Promise<string> {
    const key = name || this.defaultName;
    return this.enqueueShellCommand(key, () =>
      this.executeShellCommand(key, cmdString, directory, timeout),
    );
  }

  private enqueueShellCommand<T>(
    key: string,
    task: () => Promise<T>,
  ): Promise<T> {
    const previous = this.shellQueues.get(key) || Promise.resolve();
    const next = previous.catch(() => undefined).then(task);
    this.shellQueues.set(
      key,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return next;
  }

  private executeShellCommand(
    key: string,
    cmdString: string,
    directory: string | undefined,
    timeout: number,
  ): Promise<string> {
    const stream = this.shellStreams.get(key);
    if (!stream || this.shellReady.get(key) !== true) {
      throw new ToolError(
        "SSH_CONNECTION_FAILED",
        `Shell transport for [${key}] is not ready`,
        true,
      );
    }

    const commandId = this.generateMarkerId("command");
    const config = this.getConfig(key);
    const script = this.buildShellCommandScript(commandId, cmdString, directory, config.commandTemplate);

    const maxOutputBytes = this.getMaxOutputBytes(config);

    return new Promise<string>((resolve, reject) => {
      let settled = false;
      let timeoutId: NodeJS.Timeout;
      const scanState: ShellScanState = {
        outputStartIndex: -1,
        tail: "",
        // Whatever the previous command left behind cannot hold this command's
        // markers, so the scan starts past it.
        tailStart: (this.shellBuffers.get(key) || "").length,
        countedOutputEndIndex: -1,
        capturedOutputBytes: 0,
      };

      const cleanup = () => {
        if (timeoutId) {
          clearTimeout(timeoutId);
        }
        stream.off("data", onData);
        stream.off("close", onClose);
        stream.off("error", onError);
      };

      const finish = (error?: ToolError, output?: string) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();

        if (error) {
          reject(error);
          return;
        }

        resolve(output || "");
      };

      const resolveIfComplete = () => {
        const matched = this.extractShellCommandResult(
          key,
          commandId,
          scanState,
        );

        if (
          maxOutputBytes > 0 &&
          scanState.capturedOutputBytes > maxOutputBytes
        ) {
          // The shell channel is shared by every command on this connection,
          // so it cannot simply be closed like an exec channel: the command
          // would keep writing into the buffer. Drop the connection instead.
          this.invalidateConnection(key);
          finish(
            new ToolError(
              "OUTPUT_LIMIT_EXCEEDED",
              `[truncated] Output exceeded maxOutputBytes=${maxOutputBytes}; the command was aborted.`,
              false,
            ),
          );
          return;
        }

        if (!matched) {
          return;
        }

        this.shellBuffers.set(key, matched.remainder);
        const output = this.stripLeadingBeginMarker(
          this.cleanShellOutput(matched.output),
          commandId,
        ).trimEnd();

        if (matched.exitCode !== 0) {
          finish(
            new ToolError(
              "COMMAND_EXECUTION_ERROR",
              this.formatCommandFailure(output, "", matched.exitCode) ||
                `Command failed with exit code ${matched.exitCode}`,
              false,
              true,
            ),
          );
          return;
        }

        finish(undefined, output);
      };

      const onData = (chunk: Buffer) => {
        scanState.tail += this.appendShellBuffer(key, chunk);
        resolveIfComplete();
      };

      const onClose = () => {
        finish(
          new ToolError(
            "COMMAND_EXECUTION_ERROR",
            "Shell channel closed during command execution",
            true,
          ),
        );
      };

      const onError = (error: Error) => {
        finish(
          new ToolError(
            "COMMAND_EXECUTION_ERROR",
            `Shell channel error during command execution: ${error.message}`,
            true,
          ),
        );
      };

      stream.on("data", onData);
      stream.on("close", onClose);
      stream.on("error", onError);

      timeoutId = setTimeout(() => {
        this.invalidateConnection(key);
        finish(
          new ToolError(
            "COMMAND_TIMEOUT",
            `[timeout] Command timed out after ${timeout}ms`,
            true,
          ),
        );
      }, timeout);

      stream.write(script);
      resolveIfComplete();
    });
  }

  private buildShellCommandScript(
    commandId: string,
    cmdString: string,
    directory?: string,
    commandTemplate?: string,
  ): string {
    const beginMarker = `__MCP_BEGIN__${commandId}__`;
    const endMarker = `__MCP_END__${commandId}__RC__`;
    let commandBody = directory
      ? `cd -- ${shellQuote(directory)} && { ${cmdString}; }`
      : `{ ${cmdString}; }`;

    if (commandTemplate) {
      commandBody = applyCommandTemplate(commandTemplate, commandBody);
    }

    return [
      `printf '${beginMarker}\\n'`,
      commandBody,
      "__mcp_rc=$?",
      `printf '\\n${endMarker}%s__\\n' "$__mcp_rc"`,
      "",
    ].join("\n");
  }

  /**
   * Drop the part of the tail that can no longer start a marker: a marker only
   * straddles the boundary of the chunk that just arrived, so keeping the last
   * `markerLength - 1` characters is enough.
   */
  private trimShellScanTail(
    scanState: ShellScanState,
    markerLength: number,
  ): void {
    this.advanceShellScanTail(
      scanState,
      scanState.tail.length - Math.min(scanState.tail.length, markerLength - 1),
    );
  }

  private advanceShellScanTail(
    scanState: ShellScanState,
    offset: number,
  ): void {
    if (offset <= 0) {
      return;
    }
    scanState.tailStart += offset;
    scanState.tail = scanState.tail.slice(offset);
  }

  /**
   * Locate a finished command, scanning only the freshly arrived tail. The
   * accumulated buffer is read once, after the whole end marker is in hand.
   */
  private extractShellCommandResult(
    key: string,
    commandId: string,
    scanState: ShellScanState,
  ): ShellCommandMatch | null {
    if (scanState.outputStartIndex === -1) {
      const beginMarker = `__MCP_BEGIN__${commandId}__`;
      const beginIndex = scanState.tail.indexOf(beginMarker);
      if (beginIndex === -1) {
        this.trimShellScanTail(scanState, beginMarker.length);
        return null;
      }

      const beginLineEndIndex = scanState.tail.indexOf("\n", beginIndex);
      if (beginLineEndIndex === -1) {
        this.advanceShellScanTail(scanState, beginIndex);
        return null;
      }

      this.advanceShellScanTail(scanState, beginLineEndIndex + 1);
      scanState.outputStartIndex = scanState.tailStart;
      scanState.countedOutputEndIndex = scanState.tailStart;
    }

    // Search the fixed prefix rather than the whole pattern: its length is
    // known, which is what makes the retained overlap provably sufficient. The
    // exit code is then parsed from the short slice that follows it.
    const endPrefix = `__MCP_END__${commandId}__RC__`;
    const endIndex = scanState.tail.indexOf(endPrefix);
    if (endIndex === -1) {
      // Keep the marker overlap plus CRLF immediately before it. The command
      // wrapper emits that newline as framing, so it must not count against the
      // user's output limit.
      this.trimShellScanTail(scanState, endPrefix.length + 2);
      this.countShellOutputThrough(key, scanState, scanState.tailStart);
      return null;
    }

    const absoluteEndIndex = scanState.tailStart + endIndex;
    const buffer = this.shellBuffers.get(key) || "";
    let outputEndIndex = absoluteEndIndex;
    if (buffer[outputEndIndex - 1] === "\n") {
      outputEndIndex -= 1;
      if (buffer[outputEndIndex - 1] === "\r") {
        outputEndIndex -= 1;
      }
    }
    this.countShellOutputThrough(key, scanState, outputEndIndex);

    const exitCodeStart = endIndex + endPrefix.length;
    const matched = SHELL_EXIT_CODE_PATTERN.exec(
      scanState.tail.slice(
        exitCodeStart,
        exitCodeStart + SHELL_EXIT_CODE_MAX_LENGTH,
      ),
    );
    if (!matched) {
      // The prefix arrived but the exit code has not; resume from here.
      this.advanceShellScanTail(scanState, endIndex);
      return null;
    }

    const consumedEndIndex =
      absoluteEndIndex + endPrefix.length + matched[0].length;

    return {
      output: buffer.slice(scanState.outputStartIndex, absoluteEndIndex),
      exitCode: Number.parseInt(matched[1], 10),
      remainder: buffer.slice(consumedEndIndex),
    };
  }

  private countShellOutputThrough(
    key: string,
    scanState: ShellScanState,
    endIndex: number,
  ): void {
    if (
      scanState.outputStartIndex === -1 ||
      endIndex <= scanState.countedOutputEndIndex
    ) {
      return;
    }

    const buffer = this.shellBuffers.get(key) || "";
    scanState.capturedOutputBytes += Buffer.byteLength(
      buffer.slice(scanState.countedOutputEndIndex, endIndex),
      "utf8",
    );
    scanState.countedOutputEndIndex = endIndex;
  }

  /** Appends the decoded chunk and returns just that text. */
  private appendShellBuffer(key: string, chunk: Buffer): string {
    let decoder = this.shellDecoders.get(key);
    if (!decoder) {
      decoder = new StringDecoder("utf8");
      this.shellDecoders.set(key, decoder);
    }

    // Concatenation alone stays cheap; it is reading the result that forces the
    // rope to flatten, so nothing here may inspect the accumulated buffer.
    const text = decoder.write(chunk);
    const current = this.shellBuffers.get(key) || "";
    this.shellBuffers.set(key, current + text);
    return text;
  }

  private cleanShellOutput(output: string): string {
    return output
      .replace(ANSI_OSC_PATTERN, "")
      .replace(ANSI_CSI_PATTERN, "")
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n");
  }

  private stripLeadingBeginMarker(output: string, commandId: string): string {
    const beginPrefix = `__MCP_BEGIN__${commandId}__`;
    if (!output.startsWith(beginPrefix)) {
      return output;
    }

    const newlineIndex = output.indexOf("\n");
    if (newlineIndex === -1) {
      return "";
    }

    return output.slice(newlineIndex + 1);
  }

  private generateMarkerId(prefix: string): string {
    return `${prefix}_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
  }

  private cleanupShellState(key: string, closeStream: boolean = false): void {
    const stream = this.shellStreams.get(key);
    if (closeStream && stream) {
      try {
        stream.close();
      } catch {
        // Ignore shell close errors during cleanup.
      }
    }

    this.shellStreams.delete(key);
    this.shellReady.delete(key);
    this.shellQueues.delete(key);
    this.shellBuffers.delete(key);
    this.shellDecoders.delete(key);
  }

  private clearConnectionState(key: string): void {
    const pendingStatusCollection = this.pendingStatusCollections.get(key);
    if (pendingStatusCollection) {
      clearTimeout(pendingStatusCollection);
      this.pendingStatusCollections.delete(key);
    }

    this.cleanupShellState(key);
    this.connected.set(key, false);
    this.clients.delete(key);
    // pendingConnections 由 connect 的外层流程管理，单把密钥失败不结束整个重试。
  }

  private invalidateConnection(key: string, expected?: Client): void {
    const client = this.clients.get(key);
    if (expected && client !== expected) return;
    this.clearConnectionState(key);
    if (client) {
      try {
        client.end();
      } catch {
        // Ignore client close errors during invalidation.
      }
    }
  }
}
