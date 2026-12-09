'use strict';
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { parseCliEnginePath, resolveEngineDir, getSimulatorReleaseDir } = require('./build-simulator');
const windowsRendererSource = path.resolve(__dirname, '../packages/native-scene-renderer/windows');

/** Builds the Windows editor host against the selected Cocos engine. */
async function buildSceneRenderer(enginePath) {
    if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('The native scene renderer requires Windows x64');
    const engine = resolveEngineDir(enginePath);
    const bundled = path.resolve(__dirname, '../static/tools/cmake/bin/cmake.exe');
    const cmake = fs.existsSync(bundled) ? bundled : 'cmake';
    const source = windowsRendererSource;
    const build = path.resolve(engine, 'bin/.cache/native-scene-renderer/windows');
    const release = getSimulatorReleaseDir(engine);
    const run = args => {
        const result = spawnSync(cmake, args, { stdio: 'inherit', windowsHide: true });
        if (result.error) throw result.error;
        if (result.status !== 0) throw new Error('CMake scene renderer build failed');
    };
    run(['-S', source, '-B', build, '-G', 'Visual Studio 17 2022', '-A', 'x64', '-DCOCOS_ENGINE=' + engine.replaceAll('\\', '/'), '-DCMAKE_CONFIGURATION_TYPES=Release']);
    run(['--build', build, '--config', 'Release', '--target', 'PinKSceneHost', '--parallel', '4']);
    fs.mkdirSync(release, { recursive: true });
    fs.copyFileSync(path.join(build, 'Release/PinKSceneHost.exe'), path.join(release, 'PinKSceneHost.exe'));
    fs.copyFileSync(path.join(source, 'application.js'), path.join(release, 'pink-scene-application.js'));
    await require('./build-simulator-runtime').buildSimulatorRuntime(engine, { editor: true });
    const editor = path.join(engine, 'bin/native-scene-editor');
    const preload = [
        fs.readFileSync(path.join(source, 'editor-preload.js'), 'utf8'),
        fs.readFileSync(require.resolve('core-js-bundle/minified'), 'utf8'),
        fs.readFileSync(path.join(__dirname, '../dist/scene-runtime/editor-stub-preload.js'), 'utf8'),
        fs.readFileSync(path.join(__dirname, '../dist/scene-runtime/editor-extends.bundle.js'), 'utf8'),
    ];
    fs.writeFileSync(path.join(editor, 'pink-editor-preload.js'), preload.join('\n;\n'));
    // Publish the capability only after the matching host binary, JSB application and SDK are installed.
    const manifestPath = path.join(editor, 'src', 'simulator-artifact.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, deferredSceneOpen: true }, null, 2) + '\n');
}

if (require.main === module) buildSceneRenderer(parseCliEnginePath()).then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
module.exports = { buildSceneRenderer, windowsRendererSource };
