import { createHash, createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SSHConfig } from "../models/types.js";
import { Logger } from "./logger.js";

function matchesHost(entry: string, host: string): boolean {
  if (entry.startsWith("|1|")) {
    // OpenSSH 的 HashKnownHosts 条目固定使用 HMAC-SHA1。
    const parts = entry.split("|");
    if (parts.length !== 4 || !parts[2]) return false;
    const salt = Buffer.from(parts[2], "base64");
    return salt.length === 20 &&
      createHmac("sha1", salt).update(host).digest("base64") === parts[3];
  }
  // 只接受明确列出的主机，不能忽略同一条目中的否定规则。
  return !entry.includes("!") && entry.toLowerCase().split(",").includes(host);
}

function isKnownHost(contents: string, host: string, key: Buffer): boolean {
  const encoded = key.toString("base64");
  let found = false;
  for (const line of contents.split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/);
    if (fields[0].startsWith("#")) continue;
    if (fields[0] === "@revoked" && fields[3] === encoded) return false;
    if (fields[0].startsWith("@") || fields[2] !== encoded) continue;
    if (matchesHost(fields[0], host)) found = true;
  }
  return found;
}

export function hostVerifier(config: SSHConfig): (key: Buffer) => boolean {
  const name = config.host.toLowerCase();
  const host = config.port === 22 ? name : `[${name}]:${config.port}`;
  const pin = config.hostKeyFingerprint;
  return (key) => {
    const actual = "SHA256:" + createHash("sha256").update(key).digest("base64").replace(/=+$/, "");
    if (pin !== undefined) {
      if (pin === actual) return true;
    } else {
      try {
        const file = path.join(os.homedir(), ".ssh", "known_hosts");
        if (isKnownHost(fs.readFileSync(file, "utf8"), host, key)) return true;
      } catch {
        // 无法读取信任文件时禁止继续认证。
      }
    }
    Logger.log(`SSH host key rejected for ${host}. Verify the host independently and configure known_hosts or hostKeyFingerprint.`, "error");
    return false;
  };
}
