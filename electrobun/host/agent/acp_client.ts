/** Newline-delimited JSON-RPC to an ACP agent over its stdin/stdout. */

export class AcpError extends Error {
  constructor(message: string, public code?: number) {
    super(message);
  }
}

export type AcpHandlers = {
  onNotification: (method: string, params: any) => void;
  /** Requests from the agent. The returned value is the JSON-RPC result. */
  onRequest: (method: string, params: any) => Promise<any>;
  onExit: () => void;
};

export class AcpProcess {
  private proc: ReturnType<typeof Bun.spawn>;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private nextId = 1;
  exited = false;

  constructor(command: string[], env: Record<string, string>, private handlers: AcpHandlers) {
    this.proc = Bun.spawn(command, {
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    });
    this.read();
    this.proc.exited.then(() => this.fail("The agent process exited"));
  }

  request(method: string, params: any): Promise<any> {
    if (this.exited) return Promise.reject(new AcpError("The agent process exited"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }

  notify(method: string, params: any) {
    if (!this.exited) this.send({ method, params });
  }

  kill() {
    this.proc.kill();
    this.fail("The agent process was stopped");
  }

  private send(message: object) {
    try {
      const stdin = this.proc.stdin as import("bun").FileSink;
      stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
      stdin.flush();
    } catch (err) {
      console.error("[Agent] write failed", err);
    }
  }

  private fail(reason: string) {
    if (this.exited) return;
    this.exited = true;
    for (const { reject } of this.pending.values()) reject(new AcpError(reason));
    this.pending.clear();
    this.handlers.onExit();
  }

  private async read() {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of this.proc.stdout as ReadableStream<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line) this.dispatch(line);
        }
      }
    } catch (err) {
      console.error("[Agent] read failed", err);
    }
  }

  private dispatch(line: string) {
    let message: any;
    try {
      message = JSON.parse(line);
    } catch {
      console.error("[Agent] not JSON:", line.slice(0, 200));
      return;
    }
    const { id, method, params, result, error } = message;
    if (method && id !== undefined) {
      this.handlers.onRequest(method, params).then(
        (value) => this.send({ id, result: value }),
        (err) => this.send({ id, error: { code: err?.code ?? -32603, message: String(err?.message || err) } })
      );
    } else if (method) {
      this.handlers.onNotification(method, params);
    } else {
      const waiter = this.pending.get(id);
      if (!waiter) return;
      this.pending.delete(id);
      if (error) {
        const detail = typeof error.data === "string" ? `${error.message}: ${error.data}` : error.message;
        waiter.reject(new AcpError(detail, error.code));
      } else {
        waiter.resolve(result);
      }
    }
  }
}
