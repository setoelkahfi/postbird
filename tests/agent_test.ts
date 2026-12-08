import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createAgentService } from "../electrobun/host/agent/service";
import { createMcpServer } from "../electrobun/host/agent/mcp_server";
import { readQuery } from "../electrobun/host/agent/db_tools";

const user = process.env.PG_USER || process.env.USER || "postgres";
const config = {
  host: "localhost",
  port: Number(process.env.PG_PORT) || 5432,
  user,
  password: process.env.PG_PASSWORD || "",
  database: "postbird_test",
};
const connectionKey = "agent-test";
const TABLE = "agent_test_items";

let db: any;
beforeAll(async () => {
  db = new SQL({ ...config, username: config.user });
  await db.unsafe(`DROP TABLE IF EXISTS ${TABLE}`);
  await db.unsafe(`CREATE TABLE ${TABLE} (id int PRIMARY KEY, label text NOT NULL)`);
  await db.unsafe(`INSERT INTO ${TABLE} VALUES (1, 'secret-row-value')`);
});
afterAll(async () => {
  await db.unsafe(`DROP TABLE IF EXISTS ${TABLE}`);
  await db.close();
});

describe("agent read_query", () => {
  test("returns capped rows", async () => {
    const res = await readQuery(config, `SELECT * FROM ${TABLE};`, 10);
    expect((res.rows[0] as any).label).toBe("secret-row-value");
  });

  test.each([
    `SELECT 1) AS x; DELETE FROM ${TABLE}; SELECT * FROM (SELECT 1`,
    `SELECT 1) AS x; COMMIT; DELETE FROM ${TABLE}; SELECT * FROM (SELECT 1`,
    `WITH gone AS (DELETE FROM ${TABLE} RETURNING *) SELECT * FROM gone`,
    `DELETE FROM ${TABLE}`,
  ])("cannot write: %s", async (sql) => {
    await expect(readQuery(config, sql, 10)).rejects.toThrow();
    const [row] = await db.unsafe(`SELECT count(*)::int AS n FROM ${TABLE}`);
    expect(row.n).toBe(1);
  });
});

describe("agent MCP server", () => {
  test("needs a known bearer and keeps rows behind the opt-in", async () => {
    const mcp = createMcpServer();
    const { token, mcpServer } = mcp.grant({ config, allowRows: false, openQuery: () => {} });
    const post = (bearer: string, name: string, args: object) =>
      fetch(mcpServer.url, {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });

    expect((await post("nope", "list_tables", {})).status).toBe(401);
    const schema: any = await (await post(token, "get_schema", { table: TABLE })).json();
    expect(schema.result.content[0].text).toContain("label");
    const rows: any = await (await post(token, "read_query", { sql: `SELECT * FROM ${TABLE}` })).json();
    expect(rows.result.isError).toBe(true);
    expect(JSON.stringify(rows)).not.toContain("secret-row-value");
    mcp.revoke(token);
    expect((await post(token, "list_tables", {})).status).toBe(401);
    mcp.stop();
  });
});

// The real sidecar against a scripted OpenAI-compatible model. Needs `bun run build:agent`.
const binary = path.resolve(
  __dirname, "..", "agent", "dist",
  process.platform === "win32" ? "postbird-agent.exe" : "postbird-agent"
);

describe.skipIf(!fs.existsSync(binary))("embedded agent end to end", () => {
  const events: { type: string; payload: any }[] = [];
  const modelRequests: any[] = [];
  let model: any;
  let dataDir: string;
  let service: ReturnType<typeof createAgentService>;
  let nextTool: { name: string; args: object };

  const sse = (chunks: object[]) =>
    new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    });

  beforeAll(() => {
    model = Bun.serve({
      port: 0,
      async fetch(req) {
        if (req.url.endsWith("/models")) return Response.json({ data: [{ id: "fake-model" }] });
        const body: any = await req.json();
        modelRequests.push(body);
        if (body.messages.at(-1).role === "tool") {
          return sse([{ choices: [{ index: 0, delta: { content: "Done." }, finish_reason: "stop" }] }]);
        }
        const tool = body.tools.find((t: any) => t.function.name.endsWith(nextTool.name));
        return sse([{
          choices: [{
            index: 0,
            delta: { tool_calls: [{ index: 0, id: `call_${modelRequests.length}`, type: "function",
              function: { name: tool.function.name, arguments: JSON.stringify(nextTool.args) } }] },
            finish_reason: "tool_calls",
          }],
        }]);
      },
    });
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "postbird-agent-test-"));
    service = createAgentService({
      command: () => [binary],
      dataDir,
      clientVersion: "test",
      agentEnv: {
        POSTBIRD_AGENT_PROVIDER: "openai",
        OPENAI_API_KEY: "test",
        OPENAI_BASE_URL: `http://127.0.0.1:${model.port}/v1`,
        OPENAI_MODEL: "fake-model",
      },
      emit: (type, payload) => {
        events.push({ type, payload });
        if (type === "permission_requested") {
          const allow = payload.request.options.find((o: any) => o.kind === "allow_once");
          service.respondPermission({ requestId: payload.requestId, optionId: allow.optionId });
        }
      },
      openExternal: () => {},
    });
  });

  afterAll(() => {
    service.shutdown();
    model.stop(true);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  async function turn(sessionId: string, text: string) {
    const from = events.length;
    await service.prompt({ sessionId, text });
    for (let i = 0; i < 200; i++) {
      const seen = events.slice(from);
      if (seen.some((e) => e.type === "turn_ended")) return seen;
      await Bun.sleep(50);
    }
    throw new Error("turn did not end");
  }

  test("ignores provider variables from the shell that launched the app", async () => {
    const shell = {
      OPENAI_API_KEY: "from-the-shell",
      OPENAI_BASE_URL: "http://127.0.0.1:1/v1",
      ONDE_API_KEY: "from:shell",
    };
    const saved = Object.fromEntries(Object.keys(shell).map((name) => [name, process.env[name]]));
    Object.assign(process.env, shell);
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "postbird-agent-signed-out-"));
    const signedOut = createAgentService({
      command: () => [binary],
      dataDir: emptyDir,
      clientVersion: "test",
      emit: () => {},
      openExternal: () => {},
    });
    try {
      expect(signedOut.status().has_key).toBe(false);
      await expect(signedOut.openSession({ config, connectionKey })).rejects.toThrow("auth_required");
    } finally {
      signedOut.shutdown();
      fs.rmSync(emptyDir, { recursive: true, force: true });
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }, 30000);

  test("calls database tools, asks before reading rows, and replays history", async () => {
    const opened = await service.openSession({ config, connectionKey, allowRows: true });

    nextTool = { name: "list_tables", args: {} };
    let seen = await turn(opened.session_id, "what tables are there?");
    expect(seen.at(-1)!.payload).toEqual({ session_id: opened.session_id, stop_reason: "end_turn" });
    expect(seen.some((e) => e.type === "permission_requested")).toBe(false);
    expect(JSON.stringify(modelRequests.at(-1).messages)).toContain(TABLE);

    nextTool = { name: "read_query", args: { sql: `SELECT * FROM ${TABLE}` } };
    seen = await turn(opened.session_id, "show rows");
    expect(seen.some((e) => e.type === "permission_requested")).toBe(true);
    expect(JSON.stringify(modelRequests.at(-1).messages)).toContain("secret-row-value");

    nextTool = { name: "open_query_in_gui", args: { sql: `DROP TABLE ${TABLE}` } };
    seen = await turn(opened.session_id, "drop it");
    expect(seen.find((e) => e.type === "open_query")!.payload.sql).toBe(`DROP TABLE ${TABLE}`);

    const listed = await service.listSessions({ connectionKey });
    expect(listed.map((s: any) => s.session_id)).toContain(opened.session_id);

    const before = events.length;
    const restored = await service.openSession({ config, connectionKey, sessionId: opened.session_id });
    expect(restored.restored).toBe(true);
    expect(events.slice(before).some((e) => e.type === "session_update")).toBe(true);
  }, 30000);
});
