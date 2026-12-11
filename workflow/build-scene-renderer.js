'use strict';
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { parseCliEnginePath, resolveEngineDir, getSimulatorReleaseDir } = require('./build-simulator');
const rendererSource = path.resolve(__dirname, '../packages/native-scene-renderer');

function getRendererPlatform(platform = process.platform, arch = process.arch) {
    if (platform === 'win32' && arch === 'x64') return 'windows';
    if (platform === 'darwin' && (arch === 'arm64' || arch === 'x64')) return 'macos';
    return undefined;
}

/** Builds the native editor host against the selected Cocos engine. */
async function buildSceneRenderer(enginePath) {
    const platform = getRendererPlatform();
    if (!platform) throw new Error(`No native scene renderer for ${process.platform}/${process.arch}`);
    const windows = platform === 'windows';
    const engine = resolveEngineDir(enginePath);
    const bundled = path.resolve(__dirname, '../static/tools/cmake/bin', windows ? 'cmake.exe' : 'cmake');
    const cmake = fs.existsSync(bundled) ? bundled : 'cmake';
    const source = path.join(rendererSource, platform);
    const build = path.resolve(engine, 'bin/.cache/native-scene-renderer', windows ? platform : platform + '-' + process.arch);
    const release = getSimulatorReleaseDir(engine);
    const run = args => {
        const result = spawnSync(cmake, args, { stdio: 'inherit', windowsHide: true });
        if (result.error) throw result.error;
        if (result.status !== 0) throw new Error('CMake scene renderer build failed');
    };
    const generator = windows ? ['-G', 'Visual Studio 17 2022', '-A', 'x64', '-DCMAKE_CONFIGURATION_TYPES=Release']
        : ['-G', 'Unix Makefiles', '-DCMAKE_BUILD_TYPE=Release', '-DCMAKE_OSX_DEPLOYMENT_TARGET=12.0', '-DCMAKE_OSX_ARCHITECTURES=' + (process.arch === 'arm64' ? 'arm64' : 'x86_64')];
    run(['-S', source, '-B', build, ...generator, '-DCOCOS_ENGINE=' + engine.replaceAll('\\', '/')]);
    run(['--build', build, '--config', 'Release', '--target', 'PinKSceneHost', '--parallel', '4']);
    fs.mkdirSync(release, { recursive: true });
    const host = windows ? 'PinKSceneHost.exe' : 'PinKSceneHost';
    fs.copyFileSync(path.join(build, windows ? 'Release' : '', host), path.join(release, host));
    fs.copyFileSync(path.join(rendererSource, 'application.js'), path.join(release, 'pink-scene-application.js'));
    await require('./build-simulator-runtime').buildSimulatorRuntime(engine, { editor: true });
    const editor = path.join(engine, 'bin/native-scene-editor');
    const preload = [
        fs.readFileSync(path.join(rendererSource, 'editor-preload.js'), 'utf8'),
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
module.exports = { buildSceneRenderer, getRendererPlatform, rendererSource };
