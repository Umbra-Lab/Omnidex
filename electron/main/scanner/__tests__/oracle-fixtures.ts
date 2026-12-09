import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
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

/** A `.uasset` with the two things the Oracle reads: saved engine and name strings. */
export function writePackage(file: string, engine: string, names: string[]) {
  const [major, minor] = engine.split('.').map(Number);
  const fstring = (value: string) => {
    const wide = [...value].some((c) => c.charCodeAt(0) > 127);
    const body = Buffer.from(`${value}\0`, wide ? 'utf16le' : 'latin1');
    const length = Buffer.alloc(4);
    length.writeInt32LE(wide ? -(value.length + 1) : value.length + 1);
    return Buffer.concat([length, body]);
  };
  const head = Buffer.alloc(40);
  head.writeUInt32LE(0x9e2a83c1, 0);
  head.writeInt32LE(-8, 4);
  const version = Buffer.alloc(10);
  version.writeUInt16LE(major, 0);
  version.writeUInt16LE(minor, 2);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    Buffer.concat([
      head,
      version,
      fstring(`++UE${major}+Release-${engine}`),
      ...names.map((n) => Buffer.concat([fstring(n), Buffer.alloc(4)])),
    ]),
  );
}

export function writeFile(file: string, content = 'x') {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}
