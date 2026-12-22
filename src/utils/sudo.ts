import { randomUUID } from "node:crypto";
import type { SSHConfig } from "../models/types.js";
import { ToolError } from "./tool-error.js";
import { shellQuote } from "./shell.js";

export interface SudoConfig {
  passwordEnv: string;
  commands: string[];
}

// 只允许可信配置列出的固定程序和参数。拒绝 shell 表达式、sudo 选项和相对路径。
export function parseSudo(value: unknown, mode: unknown, template: unknown): SudoConfig | undefined {
  if (value === undefined) return undefined;
  const sudo = value as SudoConfig;
  if (!sudo || (mode && mode !== "exec") || template ||
      typeof sudo.passwordEnv !== "string" || !/^SSH_MCP_SUDO_PASSWORD(?:_[A-Z0-9_]+)?$/.test(sudo.passwordEnv) ||
      !Array.isArray(sudo.commands) || !sudo.commands.length ||
      sudo.commands.some(cmd => typeof cmd !== "string" ||
        !/^sudo \/[A-Za-z0-9_./-]+(?: [A-Za-z0-9_./:@=,+-]+)*$/.test(cmd))) {
    throw new Error("sudo requires exec mode without a template, a dedicated passwordEnv and fixed sudo commands with absolute paths");
  }
  return { passwordEnv: sudo.passwordEnv, commands: sudo.commands };
}

export function prepareSudo(config: SSHConfig, command: string, directory?: string) {
  if (!config.sudo || !/^\s*sudo(?:\s|$)/.test(command)) return;
  if (directory || !config.sudo.commands.includes(command)) {
    throw new ToolError("COMMAND_VALIDATION_FAILED", "Expected an exact configured sudo command without a working directory");
  }
  const password = process.env[config.sudo.passwordEnv];
  if (!password || /[\r\n\0]/.test(password)) {
    throw new ToolError("SSH_AUTHENTICATION_MISSING", "Missing or invalid sudo password environment variable");
  }
  const prompt = `MCP_SUDO_${randomUUID()}`;
  const argv = command.split(" ").slice(1).map(shellQuote).join(" ");
  return {
    command: `/usr/bin/sudo -k -S -p '${prompt}' -- ${argv}`,
    prompt,
    password,
  };
}
