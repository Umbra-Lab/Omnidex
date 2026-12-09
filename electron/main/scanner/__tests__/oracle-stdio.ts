import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

// biome-ignore lint/suspicious/noExplicitAny: JSON-RPC replies are read field by field.
export type Json = Record<string, any>;

/** Start the Oracle MCP server and talk to it over stdio, as a client would. */
export function startOracle(env: Record<string, string>) {
  const child: ChildProcessWithoutNullStreams = spawn(
    process.execPath,
    ['scripts/oracle-mcp/server.mjs'],
    { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const waiting = new Map<number, (message: Json) => void>();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
  let next = 1;
  const rpc = (method: string, params?: Json) =>
    new Promise<Json>((resolveReply, reject) => {
      const id = next++;
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 15_000);
      waiting.set(id, (message) => {
        clearTimeout(timer);
        resolveReply(message);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  const call = async (name: string, args: Json) =>
    (await rpc('tools/call', { name, arguments: args })).result as Json;
  const stop = async () => {
    const exited = new Promise((done) => child.once('exit', done));
    child.kill();
    await exited;
  };
  return { rpc, call, stop };
}
