import type { SFTPWrapper } from "ssh2";
import path from "node:path";
import { isRemotePathWithinRoot, normalizeRemotePath } from "./remote-path.js";
import { ToolError } from "./tool-error.js";

function realpath(sftp: SFTPWrapper, file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    sftp.realpath(file, (err, result) => err ? reject(err) : resolve(result));
  });
}

// 只有明确的 SSH_FX_NO_SUCH_FILE 才能视为新文件。悬空链接本身仍存在。
function missingLeaf(sftp: SFTPWrapper, file: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    sftp.lstat(file, (err, stats) => {
      if (err) {
        const code = (err as Error & { code?: number | string }).code;
        if (code === "ENOENT" || code === 2) {
          resolve(true);
        } else {
          reject(err);
        }
      } else if (!stats?.isSymbolicLink || stats.isSymbolicLink()) {
        reject(new Error("Refusing to write through a symbolic link"));
      } else {
        resolve(false);
      }
    });
  });
}

/** 已有目标解析完整路径，新建目标只允许在已验证的真实父目录下创建。 */
export async function resolveSftpPath(
  sftp: SFTPWrapper,
  file: string,
  roots: string[],
  creating: boolean,
): Promise<string> {
  try {
    const windows = /^[A-Za-z]:\//.test(file);
    const missing = creating && await missingLeaf(sftp, file);
    const paths = windows ? path.win32 : path.posix;
    const target = missing ? paths.dirname(file) : file;
    const canonical = await realpath(sftp, target);
    const resolved = normalizeRemotePath(
      windows ? canonical.replace(/^\/(?=[a-z]:\/)/i, "") : canonical,
    );
    const result = missing
      ? normalizeRemotePath(path.posix.join(resolved, paths.basename(file)))
      : resolved;
    if (roots.some(root => isRemotePathWithinRoot(result, root))) return result;
  } catch {
    // 无法确认实际位置时拒绝访问，不能回退到仅检查字符串前缀。
  }
  throw new ToolError("REMOTE_PATH_NOT_ALLOWED", `Cannot verify remote path within allowedRemotePaths: ${file}`);
}
