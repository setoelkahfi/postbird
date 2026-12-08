import * as crypto from "crypto";
import { getSchema, listTables, readQuery, MAX_ROWS } from "./db_tools";

/** What one agent session may reach. The bearer token is the only way in. */
export type McpGrant = {
  config: any;
  allowRows: boolean;
  openQuery: (sql: string) => void;
};

const text = { type: "string" } as const;

// readOnlyHint decides whether ed-acp asks the user first. read_query returns row data and can
// call functions, so it always asks.
export const TOOLS = [
  {
    name: "list_tables",
    description: "List tables and views of the connected database, with comments and server version.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_schema",
    description: "Columns, constraints (including foreign keys), indexes and comments of one table.",
    inputSchema: { type: "object", properties: { table: text, schema: text }, required: ["table"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "read_query",
    description: `Run one SELECT and return up to ${MAX_ROWS} rows. The user must allow row access.`,
    inputSchema: { type: "object", properties: { sql: text, limit: { type: "integer" } }, required: ["sql"] },
    annotations: { readOnlyHint: false },
  },
  {
    name: "open_query_in_gui",
    description: "Put SQL in Postbird's query editor for the user to review and run. It does not run it.",
    inputSchema: { type: "object", properties: { sql: text }, required: ["sql"] },
    annotations: { readOnlyHint: true },
  },
];

async function callTool(grant: McpGrant, name: string, args: any): Promise<any> {
  switch (name) {
    case "list_tables":
      return listTables(grant.config);
    case "get_schema":
      return getSchema(grant.config, String(args.table), args.schema ? String(args.schema) : undefined);
    case "read_query":
      if (!grant.allowRows) {
        throw new Error(
          "Row access is off for this connection. Use open_query_in_gui, or ask the user to allow row access."
        );
      }
      return readQuery(grant.config, String(args.sql), args.limit);
    case "open_query_in_gui":
      grant.openQuery(String(args.sql));
      return { opened: true, executed: false };
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

/** A loopback-only Streamable HTTP MCP server that answers every request with plain JSON. */
export function createMcpServer() {
  const grants = new Map<string, McpGrant>();
  let server: ReturnType<typeof Bun.serve> | null = null;

  async function handle(req: Request): Promise<Response> {
    const token = (req.headers.get("authorization") || "").replace(/^Bearer /i, "");
    const grant = grants.get(token);
    if (!grant) return new Response("Unauthorized", { status: 401 });
    if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });

    let message: any;
    try {
      message = await req.json();
    } catch {
      return new Response("Bad Request", { status: 400 });
    }
    const { id, method, params } = message || {};
    if (id === undefined || id === null) return new Response(null, { status: 202 });
    const reply = (body: object) => Response.json({ jsonrpc: "2.0", id, ...body });

    if (method === "initialize") {
      return reply({
        result: {
          protocolVersion: params?.protocolVersion || "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "postbird", version: "1" },
        },
      });
    }
    if (method === "ping") return reply({ result: {} });
    if (method === "tools/list") return reply({ result: { tools: TOOLS } });
    if (method === "tools/call") {
      try {
        const out = await callTool(grant, params?.name, params?.arguments || {});
        const json = JSON.stringify(out, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
        return reply({ result: { content: [{ type: "text", text: json }] } });
      } catch (err: any) {
        return reply({ result: { content: [{ type: "text", text: err?.message || String(err) }], isError: true } });
      }
    }
    return reply({ error: { code: -32601, message: `Method not found: ${method}` } });
  }

  return {
    /** Registers a grant and returns the ACP `mcpServers` entry that reaches it. */
    grant(grant: McpGrant) {
      server ??= Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 60, fetch: handle });
      const token = crypto.randomBytes(32).toString("hex");
      grants.set(token, grant);
      return {
        token,
        mcpServer: {
          type: "http",
          name: "postbird",
          url: `http://127.0.0.1:${server.port}/mcp`,
          headers: [{ name: "Authorization", value: `Bearer ${token}` }],
        },
      };
    },
    revoke(token: string) {
      grants.delete(token);
    },
    stop() {
      grants.clear();
      server?.stop(true);
      server = null;
    },
  };
}
