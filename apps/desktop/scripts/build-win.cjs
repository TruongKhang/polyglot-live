'use strict';

process.noAsar = true;

const fs = require('node:fs');
const path = require('node:path');
const builder = require('electron-builder');

// On Windows non-elevated shells, electron-builder's WineVmManager.exec spawns the
// temporary NSIS uninstaller stub with { env: { __COMPAT_LAYER: 'RunAsInvoker' } },
// which can fail with `spawn UNKNOWN`. Use electron-builder's own pure-JS
// UninstallerReader.exec instead to extract __uninstaller.exe directly from the PE/NSIS stub.
const appBuilderLibPkg = require.resolve('app-builder-lib/package.json', {
  paths: [path.dirname(require.resolve('electron-builder'))],
});
const appBuilderLibDir = path.dirname(appBuilderLibPkg);
const { WineVmManager } = require(path.join(appBuilderLibDir, 'out/vm/WineVm'));
const { UninstallerReader } = require(path.join(appBuilderLibDir, 'out/targets/nsis/nsisUtil'));

const origWineExec = WineVmManager.prototype.exec;
WineVmManager.prototype.exec = async function patchedWineExec(file, args, options, isLogOutIfDebug) {
  if (
    process.platform === 'win32' &&
    options &&
    options.env &&
    options.env.__COMPAT_LAYER === 'RunAsInvoker' &&
    typeof file === 'string' &&
    file.endsWith('.exe')
  ) {
    const uninstallerPath = path.join(path.dirname(file), `${path.basename(file, 'exe')}__uninstaller.exe`);
    await UninstallerReader.exec(file, uninstallerPath);
    return '';
  }
  return origWineExec.call(this, file, args, options, isLogOutIfDebug);
};

// Resolve hoisted monorepo dependencies (ws, electron dist) directly so packaging
// works inside the pnpm workspace without spawning npm/pnpm inside apps/desktop.
const desktopDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(desktopDir, '../..');
const resolvePaths = [desktopDir, repoRoot];
const pkg = require(path.join(desktopDir, 'package.json'));
const wsDir = fs.realpathSync(path.dirname(require.resolve('ws/package.json', { paths: resolvePaths })));
const electronPkgDir = fs.realpathSync(path.dirname(require.resolve('electron/package.json', { paths: resolvePaths })));
const electronDistDir = path.join(electronPkgDir, 'dist');
const baseBuild = pkg.build || {};
const baseFiles = Array.isArray(baseBuild.files) ? baseBuild.files : ['src/**/*', 'package.json'];

builder
  .build({
    projectDir: desktopDir,
    targets: builder.Platform.WINDOWS.createTarget(['nsis'], builder.Arch.x64),
    config: {
      ...baseBuild,
      beforeBuild: async () => false,
      ...(fs.existsSync(electronDistDir) ? { electronDist: electronDistDir } : {}),
      files: [
        ...baseFiles,
        { from: wsDir, to: 'node_modules/ws', filter: ['**/*'] },
      ],
    },
  })
  .then((artifacts) => {
    console.log('Built Windows installer artifacts:');
    for (const file of artifacts) {
      console.log(' - ' + file);
    }
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
