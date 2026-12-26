// Runs the same room server the web version uses, inside an Electron utility process. It dies with the app.
import { utilityProcess, type UtilityProcess } from 'electron';
import net from 'node:net';
import type { Logger } from 'electron-log';

const free = (port: number, host: string) => new Promise<boolean>((resolve) => {
  const s = net.createServer();
  s.once('error', () => resolve(false));
  s.listen(port, host, () => s.close(() => resolve(true)));
});
/** Fixed candidates first: the page's saved name and devices belong to its origin, and that includes the port. */
async function pickPort(candidates: number[]) {
  for (const p of candidates) if (await free(p, '0.0.0.0')) return p;
  return new Promise<number>((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '0.0.0.0', () => { const { port } = s.address() as net.AddressInfo; s.close(() => resolve(port)); });
  });
}

export interface RoomServer { origin: string; stop(): void; onExit(fn: (code: number) => void): void }

export async function startRoomServer(script: string, dataDir: string, version: string, log: Logger): Promise<RoomServer> {
  const http = await pickPort([3000, 3010, 3020, 3030]);
  const https = await pickPort([3443, 3453, 3463, 3473]);
  const child: UtilityProcess = utilityProcess.fork(script, [], {
    serviceName: 'WaveRoom room server',
    stdio: 'pipe',
    env: { ...process.env, HTTP_PORT: String(http), PORT: String(https), CLOUD_MODE: 'false', WAVEROOM_DESKTOP: '1', WAVEROOM_DATA_DIR: dataDir, WAVEROOM_VERSION: version }
  });
  let exited: number | null = null;
  const exitHandlers: ((code: number) => void)[] = [];
  child.on('exit', (code) => { exited = code; for (const fn of exitHandlers) fn(code); });
  child.stdout?.on('data', (d: Buffer) => log.info(`[server] ${d.toString().trimEnd()}`));
  child.stderr?.on('data', (d: Buffer) => log.warn(`[server] ${d.toString().trimEnd()}`));

  const origin = `http://127.0.0.1:${http}`;
  const deadline = Date.now() + 15000;
  for (;;) {
    if (exited !== null) throw new Error(`The room server stopped during startup (code ${exited}).`);
    const ok = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(1000) }).then(async (r) => ((await r.json()) as { app?: string }).app === 'waveroom', () => false);
    if (ok) break;
    if (Date.now() > deadline) { child.kill(); throw new Error('The room server did not answer within 15 seconds.'); }
    await new Promise((r) => setTimeout(r, 60));
  }
  return { origin, stop: () => { child.kill(); }, onExit: (fn) => { exitHandlers.push(fn); } };
}
