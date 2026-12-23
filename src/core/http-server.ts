import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { McpServer, createMcpHandler, isLegacyRequest, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import type { HttpListenConfig } from "../models/types.js";
import { DISCOVERY_META } from "../config/server.js";
import { Logger } from "../utils/logger.js";

const JSON_RPC_HEADERS = {
  "Content-Type": "application/json",
};

function isIpv4Loopback(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) {
    return false;
  }

  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN));
  return octets.every((octet) => Number.isInteger(octet) && octet >= 0 && octet <= 255) && octets[0] === 127;
}

/**
 * Loopback bind addresses. A dotted 127.0.0.0/8 address, localhost, and ::1 stay on this machine.
 * Names that only start with "127." are not loopback.
 */
export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "localhost" || normalized === "::1" || isIpv4Loopback(normalized);
}

function hostHeaderName(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

function formatEndpoint(host: string, port: number, httpPath: string): string {
  const formattedHost = host.includes(":") ? `[${host}]` : host;
  return `http://${formattedHost}:${port}${httpPath}`;
}

// 通配监听时使用当前连接的本机地址，不能从客户端请求头推导可信主机。
export function allowedHostHeaders(listenHost: string, port: number, localAddress?: string): string[] {
  if (listenHost === "0.0.0.0" || listenHost === "::") {
    if (!localAddress) return [];
    listenHost = localAddress.replace(/^::ffff:(?=\d+\.)/i, "");
  }

  const names = new Set<string>([hostHeaderName(listenHost.toLowerCase())]);
  if (isLoopbackHost(listenHost)) {
    names.add("127.0.0.1");
    names.add("localhost");
    names.add("[::1]");
  }

  return [...names].flatMap((name) => {
    const withPort = `${name}:${port}`;
    return port === 80 ? [withPort, name] : [withPort];
  });
}

function safeEqual(provided: string, expected: string): boolean {
  const providedBuffer = Buffer.from(provided);
  const expectedBuffer = Buffer.from(expected);
  if (providedBuffer.length !== expectedBuffer.length) {
    return false;
  }
  return timingSafeEqual(providedBuffer, expectedBuffer);
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.writableEnded) {
    return;
  }
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...JSON_RPC_HEADERS,
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

/**
 * Streamable HTTP front door. Each request gets its own MCP server and transport
 * so concurrent clients do not share JSON-RPC state. SSH sessions stay in the
 * process-wide connection manager.
 */
export class McpHttpServer {
  private server?: Server;
  private readonly sockets = new Set<Socket>();
  private closed = false;

  private readonly handler: ReturnType<typeof createMcpHandler>;
  private readonly dispatch: ReturnType<typeof toNodeHandler>;

  constructor(
    private readonly config: HttpListenConfig,
    createMcpServer: () => McpServer,
  ) {
    const onerror = (error: Error) => Logger.log(`MCP HTTP transport error: ${error.message}`, "error");
    this.handler = createMcpHandler(createMcpServer, { legacy: "reject", responseMode: "json", onerror });
    this.dispatch = toNodeHandler({
      fetch: async (request) => {
        // 使用同一份已解析的请求体分流，格式错误时交回 SDK 生成协议错误。
        const parsedBody = request.method === "POST"
          ? await request.clone().json().catch(() => undefined)
          : undefined;
        if (parsedBody?.method === "server/discover" && parsedBody.params?._meta === undefined &&
            !request.headers.has("MCP-Protocol-Version")) {
          parsedBody.params = { ...parsedBody.params, _meta: DISCOVERY_META };
          request.headers.set("MCP-Protocol-Version", DISCOVERY_META["io.modelcontextprotocol/protocolVersion"]);
          if (!request.headers.has("Mcp-Method")) request.headers.set("Mcp-Method", "server/discover");
        }
        if (!await isLegacyRequest(request, parsedBody)) return this.handler.fetch(request, { parsedBody });
        // SDK 默认的旧版回退返回 SSE，已有客户端依赖单次 JSON 响应。
        const server = createMcpServer();
        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        try {
          await server.connect(transport);
          return await transport.handleRequest(request, { parsedBody });
        } finally {
          await server.close();
        }
      },
    }, { onerror });
  }

  async listen(): Promise<string> {
    const httpServer = createServer((req, res) => {
      void this.handle(req, res);
    });
    this.server = httpServer;

    httpServer.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => this.sockets.delete(socket));
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        httpServer.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        httpServer.off("error", onError);
        const address = httpServer.address();
        if (!address || typeof address === "string") {
          reject(new Error("HTTP server did not bind a TCP port"));
          return;
        }
        resolve();
      };
      httpServer.once("error", onError);
      httpServer.once("listening", onListening);
      httpServer.listen(this.config.port, this.config.host);
    });

    httpServer.on("error", (error) => {
      Logger.log(`HTTP server error: ${error.message}`, "error");
    });

    const address = httpServer.address();
    if (!address || typeof address === "string") {
      throw new Error("HTTP server did not bind a TCP port");
    }

    return formatEndpoint(this.config.host, address.port, this.config.path);
  }

  async close(): Promise<void> {
    const httpServer = this.server;
    if (!httpServer || this.closed) {
      return;
    }
    this.closed = true;
    await this.handler.close();
    if (!httpServer.listening) {
      return;
    }

    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1000);
      httpServer.close(() => {
        clearTimeout(timer);
        resolve();
      });
      for (const socket of this.sockets) {
        socket.destroy();
      }
    });
  }

  private requestPath(req: IncomingMessage): string | undefined {
    try {
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      return pathname.replace(/\/+$/, "") || "/";
    } catch {
      return undefined;
    }
  }

  private authorized(req: IncomingMessage): boolean {
    const token = this.config.token;
    if (!token) {
      return true;
    }

    const header = req.headers.authorization;
    if (typeof header !== "string") {
      return false;
    }

    const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
    if (!match) {
      return false;
    }

    return safeEqual(match[1], token);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const pathname = this.requestPath(req);
      if (!pathname) {
        writeJson(res, 400, {
          jsonrpc: "2.0",
          error: { code: -32600, message: "Invalid request URL" },
          id: null,
        });
        return;
      }

      if (pathname !== this.config.path) {
        writeJson(res, 404, {
          jsonrpc: "2.0",
          error: { code: -32001, message: "Not found" },
          id: null,
        });
        return;
      }

      // 新旧协议共用入口。拒绝重复头，不信任代理转发的主机或协议。
      const { host, origin } = req.headersDistinct;
      const authority = host?.[0]?.toLowerCase();
      const { localPort, localAddress } = req.socket;
      const directHost = !!authority && !!localPort &&
        allowedHostHeaders(this.config.host, localPort, localAddress).includes(authority);
      if (!authority || host?.length !== 1 || (!directHost && !this.config.allowedHosts?.includes(authority))) {
        writeJson(res, 403, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Host" } });
        return;
      }

      if (origin) {
        const source = origin[0]?.toLowerCase();
        // 代理可能终止 TLS，额外的 Host 不自动授权对应的明文 HTTP 来源。
        const sameOrigin = directHost && source === `http://${authority.replace(/:80$/, "")}`;
        if (origin.length !== 1 || !source || (!sameOrigin && !this.config.allowedOrigins?.includes(source))) {
          writeJson(res, 403, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Origin" } });
          return;
        }
      }

      if (!this.authorized(req)) {
        res.setHeader("WWW-Authenticate", 'Bearer realm="ssh-mcp-server"');
        writeJson(res, 401, {
          jsonrpc: "2.0",
          error: { code: -32001, message: "Unauthorized" },
          id: null,
        });
        return;
      }

      await this.dispatch(req, res);
    } catch (error) {
      Logger.log(`HTTP request failed: ${(error as Error).message}`, "error");
      writeJson(res, 500, {
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal error" },
        id: null,
      });
    }
  }
}
