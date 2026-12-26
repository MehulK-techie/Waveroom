#!/usr/bin/env node
// Rebuilds public/vendor/media.js: the parts of Mediabunny (MPL-2.0) the browser client uses to write and trim clips.
// The client is served without a build step, so the result is committed. Run after updating the dependency:
//   npm run vendor:media
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
const { version } = JSON.parse(readFileSync(new URL('../node_modules/mediabunny/package.json', import.meta.url), 'utf8'));
await build({
  stdin: {
    contents: `export { Input, UrlSource, BlobSource, ALL_FORMATS, Output, BufferTarget, StreamTarget, Mp4OutputFormat, WebMOutputFormat, Conversion, EncodedVideoPacketSource, EncodedAudioPacketSource, EncodedPacket } from 'mediabunny';`,
    resolveDir: new URL('..', import.meta.url).pathname
  },
  outfile: new URL('../public/vendor/media.js', import.meta.url).pathname,
  bundle: true, format: 'esm', platform: 'browser', target: 'es2022', minify: true, legalComments: 'none',
  banner: { js: `/* Mediabunny ${version}, MPL-2.0, https://github.com/Vanilagy/mediabunny (unmodified source, bundled) */` }
});
console.log('[vendor] public/vendor/media.js');
