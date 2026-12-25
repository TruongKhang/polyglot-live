'use strict';

process.noAsar = true;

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

builder
  .build({
    targets: builder.Platform.WINDOWS.createTarget(['nsis'], builder.Arch.x64),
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
