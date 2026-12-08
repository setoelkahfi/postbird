/** The ACP client side of the embedded agent: sessions, permissions and webview events. */
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { AcpError, AcpProcess } from "./acp_client";
import { createMcpServer, type McpGrant } from "./mcp_server";

export const AUTH_REQUIRED = "auth_required";
const AUTH_REQUIRED_CODE = -32000;
const API_KEY_VARS = ["ONDE_API_KEY", "OPENAI_API_KEY"];
// Variables that choose the agent's model provider. Ones exported in the shell that launched
// Postbird are for other tools: inheriting them would send the database to that provider.
const PROVIDER_VAR = /^(OPENAI|ONDE|POSTBIRD_AGENT)_/i;

export type AgentEventType = "session_update" | "permission_requested" | "turn_ended" | "open_query";

export type AgentServiceOptions = {
  /** The agent command, or null when no binary ships for this build. */
  command: () => string[] | null;
  /** Provider variables to hand the agent on purpose. Tests use it for a fake model. */
  agentEnv?: Record<string, string>;
  /** Where the agent keeps its sign-in and sessions. */
  dataDir: string;
  clientVersion: string;
  emit: (type: AgentEventType, payload: any) => void;
  openExternal: (url: string) => void;
};

export type AgentOpenParams = {
  config: any;
  /** Names the connection across restarts; history is kept per key. Not the SSH tunnel port. */
  connectionKey: string;
  allowRows?: boolean;
  sessionId?: string;
};

export function createAgentService(options: AgentServiceOptions) {
  const mcp = createMcpServer();
  let agent: AcpProcess | null = null;
  let starting: Promise<AcpProcess> | null = null;
  let authMethodId = "onde";
  const sessions = new Map<string, { token: string; grant: McpGrant }>();
  const permissions = new Map<string, { sessionId: string; resolve: (result: any) => void }>();

  function agentEnvironment(): Record<string, string> {
    const inherited = Object.entries(process.env).filter(([name]) => !PROVIDER_VAR.test(name));
    return {
      ...(Object.fromEntries(inherited) as Record<string, string>),
      ...options.agentEnv,
      POSTBIRD_AGENT_DATA_DIR: options.dataDir,
    };
  }

  function settlePermissions(sessionId?: string) {
    for (const [requestId, waiter] of permissions) {
      if (sessionId && waiter.sessionId !== sessionId) continue;
      permissions.delete(requestId);
      waiter.resolve({ outcome: { outcome: "cancelled" } });
    }
  }

  function onExit() {
    agent = null;
    starting = null;
    settlePermissions();
    for (const { token } of sessions.values()) mcp.revoke(token);
    sessions.clear();
  }

  async function onRequest(method: string, params: any): Promise<any> {
    if (method === "session/request_permission") {
      const requestId = crypto.randomUUID();
      return new Promise((resolve) => {
        permissions.set(requestId, { sessionId: params.sessionId, resolve });
        options.emit("permission_requested", { requestId, request: params });
      });
    }
    if (method === "elicitation/create" && params?.mode === "url" && /^https:\/\//i.test(params.url)) {
      options.openExternal(params.url);
      return { action: "accept" };
    }
    throw new AcpError(`Method not found: ${method}`, -32601);
  }

  function connect(): Promise<AcpProcess> {
    if (agent && !agent.exited && starting) return starting;
    const command = options.command();
    if (!command) return Promise.reject(new Error("The agent is not available in this build"));
    fs.mkdirSync(options.dataDir, { recursive: true });
    const proc = new AcpProcess(command, agentEnvironment(), {
      onRequest,
      onNotification: (method, params) => {
        if (method === "session/update") options.emit("session_update", params);
      },
      onExit: () => {
        if (agent === proc) onExit();
      },
    });
    agent = proc;
    starting = proc
      .request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { elicitation: { url: {} } },
        clientInfo: { name: "postbird", version: options.clientVersion },
      })
      .then((init) => {
        authMethodId = init?.authMethods?.[0]?.id || authMethodId;
        return proc;
      })
      .catch((err) => {
        proc.kill();
        throw err;
      });
    return starting;
  }

  async function call(method: string, params: any): Promise<any> {
    const proc = await connect();
    try {
      return await proc.request(method, params);
    } catch (err: any) {
      if (err?.code === AUTH_REQUIRED_CODE) throw new Error(AUTH_REQUIRED);
      throw err;
    }
  }

  function workspace(connectionKey: string): string {
    const id = crypto.createHash("sha256").update(connectionKey).digest("hex").slice(0, 16);
    const dir = path.join(options.dataDir, "workspaces", id);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  return {
    status() {
      let storedKey = false;
      try {
        const env = fs.readFileSync(path.join(options.dataDir, "env"), "utf8");
        storedKey = API_KEY_VARS.some((name) => env.includes(`${name}=`));
      } catch {}
      return {
        available: options.command() !== null,
        has_key: storedKey || API_KEY_VARS.some((name) => Boolean(options.agentEnv?.[name])),
      };
    },

    async authenticate() {
      await call("authenticate", { methodId: authMethodId });
      return { success: true };
    },

    async logout() {
      await call("logout", {});
      agent?.kill();
      return { success: true };
    },

    async openSession({ config, connectionKey, allowRows = false, sessionId }: AgentOpenParams) {
      await connect();
      let id = sessionId;
      const grant: McpGrant = {
        config,
        allowRows,
        openQuery: (sql) => options.emit("open_query", { session_id: id, sql }),
      };
      const { token, mcpServer } = mcp.grant(grant);
      const params = { cwd: workspace(connectionKey), mcpServers: [mcpServer] };
      try {
        const result = sessionId
          ? await call("session/load", { ...params, sessionId })
          : await call("session/new", params);
        id = sessionId || (result.sessionId as string);
        const previous = sessions.get(id);
        if (previous) mcp.revoke(previous.token);
        sessions.set(id, { token, grant });
        return { session_id: id, restored: Boolean(sessionId), config_options: result?.configOptions || [] };
      } catch (err) {
        mcp.revoke(token);
        throw err;
      }
    },

    async listSessions({ connectionKey }: { connectionKey: string }) {
      const result = await call("session/list", { cwd: workspace(connectionKey) });
      return (result?.sessions || []).map((s: any) => ({
        session_id: s.sessionId,
        title: s.title ?? null,
        updated_at: s.updatedAt ?? null,
      }));
    },

    /** Returns at once; the turn reports back with a `turn_ended` event. */
    async prompt({ sessionId, text }: { sessionId: string; text: string }) {
      const proc = await connect();
      if (!sessions.has(sessionId)) throw new Error("The session is closed. Open it again.");
      proc.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }).then(
        (result) => options.emit("turn_ended", { session_id: sessionId, stop_reason: result?.stopReason }),
        (err) =>
          options.emit("turn_ended", {
            session_id: sessionId,
            error: err?.code === AUTH_REQUIRED_CODE ? AUTH_REQUIRED : String(err?.message || err),
          })
      );
      return { success: true };
    },

    async cancel({ sessionId }: { sessionId: string }) {
      agent?.notify("session/cancel", { sessionId });
      settlePermissions(sessionId);
      return { success: true };
    },

    async respondPermission({ requestId, optionId }: { requestId: string; optionId?: string }) {
      const waiter = permissions.get(requestId);
      if (!waiter) return { success: false };
      permissions.delete(requestId);
      waiter.resolve({
        outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" },
      });
      return { success: true };
    },

    async setConfigOption({ sessionId, configId, value }: { sessionId: string; configId: string; value: any }) {
      const params: any = { sessionId, configId, value };
      if (typeof value === "boolean") params.type = "boolean";
      const result = await call("session/set_config_option", params);
      return { config_options: result?.configOptions || [] };
    },

    async setRowAccess({ sessionId, allowRows }: { sessionId: string; allowRows: boolean }) {
      const session = sessions.get(sessionId);
      if (session) session.grant.allowRows = allowRows;
      return { success: Boolean(session) };
    },

    shutdown() {
      agent?.kill();
      mcp.stop();
    },
  };
}

export type AgentService = ReturnType<typeof createAgentService>;
