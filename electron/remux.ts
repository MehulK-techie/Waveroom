// Rewrites a finished recording so players can seek: MediaRecorder output has no duration and no index.
// Streams are copied, never re-encoded, so an hour of video takes seconds.
import { spawn } from 'node:child_process';
import { ALL_FORMATS, EncodedAudioPacketSource, EncodedPacketSink, EncodedVideoPacketSource, FilePathSource, FilePathTarget, Input, Mp4OutputFormat, Output, WebMOutputFormat } from 'mediabunny';

export async function remux(source: string, target: string, mime: string): Promise<{ durationMs: number }> {
  const input = new Input({ source: new FilePathSource(source), formats: ALL_FORMATS });
  const output = new Output({ format: /mp4/.test(mime) ? new Mp4OutputFormat({ fastStart: false }) : new WebMOutputFormat(), target: new FilePathTarget(target) });
  try {
    const video = await input.getPrimaryVideoTrack();
    const audio = await input.getPrimaryAudioTrack();
    if (!video?.codec && !audio?.codec) throw new Error('No media tracks');
    let end = 0;
    const copies: (() => Promise<void>)[] = [];
    if (video?.codec) {
      const out = new EncodedVideoPacketSource(video.codec);
      output.addVideoTrack(out, { rotation: video.rotation });
      const meta = { decoderConfig: (await video.getDecoderConfig()) ?? undefined };
      copies.push(async () => {
        for await (const p of new EncodedPacketSink(video).packets()) { await out.add(p, meta); end = Math.max(end, p.timestamp + p.duration); }
        out.close();
      });
    }
    if (audio?.codec) {
      const out = new EncodedAudioPacketSource(audio.codec);
      output.addAudioTrack(out);
      const meta = { decoderConfig: (await audio.getDecoderConfig()) ?? undefined };
      copies.push(async () => {
        for await (const p of new EncodedPacketSink(audio).packets()) { await out.add(p, meta); end = Math.max(end, p.timestamp + p.duration); }
        out.close();
      });
    }
    await output.start();
    await Promise.all(copies.map((copy) => copy()));
    await output.finalize();
    return { durationMs: end * 1000 };
  } catch (err) {
    if (output.state !== 'finalized') await output.cancel().catch(() => {});
    throw err;
  } finally {
    input.dispose();
  }
}

/**
 * MP4 whose sound is Opus doesn't play everywhere (older Windows Media Player, QuickTime). If FFmpeg is installed,
 * convert only the sound to AAC and copy the video. Without FFmpeg, the plain remux is used.
 */
export async function finalizeMedia(source: string, target: string, mime: string): Promise<{ durationMs: number }> {
  const done = await remux(source, target, mime);
  if (!/mp4/.test(mime)) return done;
  const aac = `${target}.aac.mp4`;
  const ok = await run('ffmpeg', ['-v', 'error', '-y', '-i', target, '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', aac]);
  const { rename, rm } = await import('node:fs/promises');
  if (ok) await rename(aac, target); else await rm(aac, { force: true });
  return done;
}

const run = (cmd: string, args: string[]) => new Promise<boolean>((resolve) => {
  const p = spawn(cmd, args, { stdio: 'ignore', windowsHide: true });
  p.on('error', () => resolve(false)); // not installed
  p.on('exit', (code) => resolve(code === 0));
});
