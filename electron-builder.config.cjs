// Packages the Electron app. Signing switches on by itself when the credentials are in the environment.
const { version } = require('./package.json');

const env = process.env;
const macCert = Boolean(env.CSC_LINK || env.CSC_NAME);
const notarize = macCert && Boolean(env.APPLE_API_KEY && env.APPLE_API_KEY_ID && env.APPLE_API_ISSUER);
const windowsCert = Boolean(env.WIN_CSC_LINK);

/** @type {import('electron-builder').Configuration} */
module.exports = {
  appId: 'dev.mehulk.waveroom.desktop',
  productName: 'WaveRoom',
  copyright: 'Copyright © 2026 Mehul Kumar',
  directories: { output: 'dist-desktop', buildResources: 'desktop/resources' },
  // The release workflow sets the version from the tag (v1.0.0 becomes 1.0.0).
  extraMetadata: { name: 'waveroom', version: env.WAVEROOM_RELEASE_VERSION || version, main: 'build/electron/main.cjs', desktopName: 'waveroom.desktop' },
  // Everything is bundled by esbuild, so no node_modules folder ships.
  files: ['build/electron/*.cjs', 'package.json', '!node_modules/**/*'],
  extraResources: [
    { from: 'build/server', to: 'server', filter: ['**/*', '!**/*.map'] },
    { from: 'src-tauri/icons', to: 'icons', filter: ['icon.png', '32x32.png'] }
  ],
  asar: true,
  npmRebuild: false,
  electronLanguages: ['en-US'],
  protocols: [{ name: 'WaveRoom invite', schemes: ['waveroom'] }],
  publish: [{ provider: 'github', owner: 'MehulK-techie', repo: 'Waveroom', releaseType: 'draft' }],
  electronFuses: {
    runAsNode: false,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
    grantFileProtocolExtraPrivileges: false
  },

  linux: {
    target: ['AppImage', 'rpm', 'deb'],
    category: 'AudioVideo',
    executableName: 'waveroom',
    syncDesktopName: true,
    maintainer: 'Mehul Kumar <noreply@github.com>',
    synopsis: 'Movie nights, music and calls with friends',
    description: 'Watch, listen and talk together, with instant clips and recordings on your own computer.',
    icon: 'desktop/resources/icon.png',
    artifactName: '${productName}-${version}-linux-${arch}.${ext}',
    desktop: { entry: { StartupWMClass: 'waveroom', Keywords: 'movie;music;call;screen share;' } }
  },
  // Electron apps share identical files, so build-id links would clash with other Electron packages on Fedora.
  rpm: { fpm: ['--rpm-rpmbuild-define=_build_id_links none'] },
  toolsets: { appimage: '1.0.3' }, // static runtime: works without libfuse2, which Fedora no longer installs

  win: {
    target: [{ target: 'nsis', arch: ['x64'] }],
    icon: 'desktop/resources/icon.ico',
    artifactName: '${productName}-${version}-windows-${arch}.${ext}',
    // TODO before leaving beta: buy an Authenticode certificate, set WIN_CSC_LINK, WIN_CSC_KEY_PASSWORD and
    // WIN_PUBLISHER_NAME. Until then updates are only checked by their SHA-512 from the GitHub release.
    verifyUpdateCodeSignature: windowsCert,
    ...(windowsCert ? { signtoolOptions: { publisherName: env.WIN_PUBLISHER_NAME } } : {})
  },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    shortcutName: 'WaveRoom',
    include: 'desktop/resources/installer.nsh'
  },

  mac: {
    target: [{ target: 'dmg', arch: ['arm64', 'x64'] }, { target: 'zip', arch: ['arm64', 'x64'] }],
    category: 'public.app-category.video',
    icon: 'desktop/resources/icon.icns',
    artifactName: '${productName}-${version}-mac-${arch}.${ext}',
    darkModeSupport: true,
    // Apple Silicon refuses to start an app with no signature at all, so a build without a certificate gets an ad-hoc one.
    // WAVEROOM_MAC_UNSIGNED=1 skips signing completely.
    hardenedRuntime: macCert,
    ...(macCert ? {} : { identity: env.WAVEROOM_MAC_UNSIGNED ? null : '-' }),
    gatekeeperAssess: false,
    entitlements: 'desktop/resources/entitlements.mac.plist',
    entitlementsInherit: 'desktop/resources/entitlements.mac.inherit.plist',
    notarize,
    extendInfo: {
      NSCameraUsageDescription: 'WaveRoom uses your camera when you turn it on in a room.',
      NSMicrophoneUsageDescription: 'WaveRoom uses your microphone so friends in the room can hear you.',
      NSAudioCaptureUsageDescription: 'WaveRoom shares the sound of this Mac when you share a movie or music.',
      NSScreenCaptureUsageDescription: 'WaveRoom shares the screen or window you pick with your room.'
    }
  }
};
