import type { ClientChannel } from "ssh2";
import { StringDecoder } from "node:string_decoder";

export interface MenuStep {
  expect: string;
  send?: string;
}

export function parseMenu(value: unknown, mode: unknown): MenuStep[] | undefined {
  if (value === undefined) return undefined;
  if (mode !== "shell" || !Array.isArray(value) || !value.length || value.length > 20) {
    throw new Error("shellMenu requires shell mode and 1-20 steps");
  }
  return value.map((step, index) => {
    if (!step || typeof step.expect !== "string" || !step.expect.trim() ||
        step.expect.length > 512 || (step.send !== undefined &&
        (typeof step.send !== "string" || step.send.length > 512 || /[\x00-\x1f\x7f]/.test(step.send)))) {
      throw new Error(`Invalid shellMenu step ${index + 1}`);
    }
    return { expect: step.expect, send: step.send };
  });
}

/** 仅匹配固定提示文本。菜单完成前禁止发送 shell 探针，不记录菜单内容。 */
export function runMenu(stream: ClientChannel, steps: MenuStep[], timeout: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const decoder = new StringDecoder("utf8");
    let pending = "";
    let index = 0;
    const timer = setTimeout(() => finish(new Error(`shellMenu timed out at step ${index + 1}`)), timeout);
    function finish(error?: Error) {
      clearTimeout(timer);
      stream.off("data", onData);
      stream.off("error", finish);
      stream.off("close", onClose);
      if (error) reject(error);
      else resolve();
    }
    function onClose() {
      finish(new Error("SSH channel closed during shellMenu"));
    }
    function onData(chunk: Buffer) {
      pending += decoder.write(chunk);
      while (index < steps.length) {
        const { expect, send } = steps[index];
        const start = pending.indexOf(expect);
        if (start < 0) {
          pending = pending.slice(-expect.length);
          return;
        }
        pending = pending.slice(start + expect.length);
        index++;
        if (send !== undefined) {
          // 丢弃响应前已到达的内容，避免同一屏重复触发下一步。
          pending = "";
          try {
            stream.write(send + "\n");
          } catch (error) {
            finish(error as Error);
            return;
          }
        }
      }
      finish();
    }
    stream.once("error", finish);
    stream.once("close", onClose);
    stream.on("data", onData);
  });
}
