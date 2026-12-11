const fs = require('fs-extra');
const path = require('path');
const { realpathSync } = require('fs');
const { parseCliEnginePath, resolveEngineDir } = require('./build-simulator');

const rootDir = path.resolve(__dirname, '..');
const defaultSpineFeature = 'spine-3.8';

// ccbuild accepts feature units as independent entry points. Add the engine's own
// editor exports to the same Rollup graph so all editor modules share the native
// cc constructors. The selected engine checkout and its normal player build stay intact.
async function withEditorExports(engineDir, query, build) {
    const cache = path.join(engineDir, 'bin', '.cache');
    await fs.ensureDir(cache);
    const stage = await fs.mkdtemp(path.join(cache, 'scene-editor-sources-'));
    const linked = [];
    try {
        for (const name of ['@types', 'external', 'native', 'vendor']) {
            if (await fs.pathExists(path.join(engineDir, name))) {
                await fs.symlink(path.join(engineDir, name), path.join(stage, name), 'junction');
                linked.push(path.join(stage, name));
            }
        }
        for (const name of ['cocos', 'pal', 'exports', 'extensions', 'editor/exports', 'editor/src', 'package.json', 'tsconfig.json', 'babel.config.js', 'predefine.ts', 'DebugInfos.json', 'DebugInfos.d.ts']) {
            const original = path.join(engineDir, name);
            if (await fs.pathExists(original)) await fs.copy(original, path.join(stage, name));
        }
        // ccbuild's node resolver is jailed to its engine root. Real copies of
        // the engine's runtime npm modules are required inside that root.
        const { dependencies } = await fs.readJson(path.join(engineDir, 'package.json'));
        for (const name of Object.keys(dependencies || {})) {
            const installed = path.join(engineDir, 'node_modules', name);
            if (name.startsWith('@cocos/') && name !== '@cocos/ccbuild' && await fs.pathExists(path.join(installed, 'package.json'))) {
                await fs.copy(installed, path.join(stage, 'node_modules', name), { filter: source => !source.includes(path.sep + '.git' + path.sep) });
            }
        }
        const config = require('json5').parse(await fs.readFile(path.join(engineDir, 'cc.config.json'), 'utf8'));
        // The native player preset erases these decorators even in EDITOR mode.
        // Camera/renderer edit-mode execution and Inspector metadata depend on them.
        config.optimizeDecorators.editorDecorators = [];
        const entries = {};
        for (const id of query.getEditorPublicModules()) {
            const name = id.slice('cc/editor/'.length);
            const unit = 'pink-editor-' + name;
            await fs.outputFile(path.join(stage, 'exports', unit + '.ts'), `export * from '../editor/exports/${name}';\n`);
            entries[id] = unit;
        }
        config.features['pink-editor-exports'] = { modules: Object.values(entries) };
        await fs.outputJson(path.join(stage, 'cc.config.json'), config);
        await build(stage, entries);
    } finally {
        for (const link of linked) await fs.unlink(link);
        await fs.remove(stage);
    }
}

function resolveModule(request, engineDir) {
    const resolved = require.resolve(request, {
        paths: [engineDir, rootDir],
    });
    return {
        resolved,
        exports: require(resolved),
    };
}

function normalizeEngineDir(engineDir) {
    try {
        let resolved = realpathSync.native(engineDir);
        if (resolved.startsWith('\\\\?\\')) {
            resolved = resolved.slice(4);
        }
        return resolved;
    } catch (error) {
        console.warn(`Failed to normalize engine path "${engineDir}":`, error);
        return engineDir;
    }
}

function getSimulatorStaticDir(enginePath) {
    return path.join(resolveEngineDir(enginePath), 'bin', 'simulator');
}

function getSimulatorRuntimeBuildPlatform() {
    if (process.platform === 'win32') {
        return 'WINDOWS';
    }
    if (process.platform === 'darwin') {
        return 'MAC';
    }
    return 'NATIVE';
}

function getSystemJsPlatform() {
    return process.platform === 'win32' ? 'windows' : 'mac';
}

function selectSpineFeature(features, preferredFeature) {
    const available = features.filter((feature) => feature.startsWith('spine-'));
    const selected = preferredFeature || process.env.SIMULATOR_SPINE_FEATURE || defaultSpineFeature;
    if (available.length === 0) {
        return { selected: undefined, features };
    }

    if (!available.includes(selected)) {
        throw new Error(`Simulator runtime build spine feature "${selected}" is unavailable. Available spine features: ${available.join(', ')}`);
    }

    return {
        selected,
        features: features.filter((feature) => !feature.startsWith('spine-')).concat(selected),
    };
}

function buildImportMap(featureUnits) {
    const importMap = {
        imports: {
            'cc/env': './builtin/cce.env.js',
            'cce.env': './builtin/cce.env.js',
        },
    };

    for (const featureUnit of featureUnits) {
        importMap.imports[`cce:/internal/x/cc-fu/${featureUnit}`] = `./cocos-js/${featureUnit}.js`;
    }

    return importMap;
}

function parseSimulatorSpineFeature(argv = process.argv.slice(2)) {
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--spineFeature') {
            return argv[i + 1];
        }
        if (arg.startsWith('--spineFeature=')) {
            return arg.slice('--spineFeature='.length);
        }
    }
    return undefined;
}

async function buildSimulatorRuntime(enginePath, options = {}) {
    if (process.env.SKIP_SIMULATOR_BUILD === '1' || process.env.SKIP_SIMULATOR_RUNTIME_BUILD === '1') {
        console.log('Skip simulator runtime build because SKIP_SIMULATOR_BUILD=1 or SKIP_SIMULATOR_RUNTIME_BUILD=1');
        return;
    }

    const engineDir = normalizeEngineDir(resolveEngineDir(enginePath));
    const editor = options.editor === true;
    const staticDir = editor ? path.join(engineDir, 'bin', 'native-scene-editor', 'src') : getSimulatorStaticDir(engineDir);
    const engineOutput = editor ? path.join(staticDir, 'cocos-js') : path.join(engineDir, 'bin', 'native-preview');

    const ccbuildModule = resolveModule('@cocos/ccbuild', engineDir);
    const moduleSystemModule = resolveModule('@cocos/module-system', engineDir);
    const polyfillsModule = resolveModule('@cocos/build-polyfills', engineDir);

    console.log(`Building simulator runtime with engine: ${engineDir}`);
    console.log(`Using @cocos/ccbuild from: ${ccbuildModule.resolved}`);
    console.log(`Using @cocos/module-system from: ${moduleSystemModule.resolved}`);
    console.log(`Using @cocos/build-polyfills from: ${polyfillsModule.resolved}`);

    const { buildEngine, StatsQuery } = ccbuildModule.exports;
    const { build: buildSystemJs } = moduleSystemModule.exports;
    const buildPolyfills = polyfillsModule.exports.default || polyfillsModule.exports;

    if (typeof buildEngine !== 'function' || typeof StatsQuery?.create !== 'function') {
        throw new Error('Failed to load @cocos/ccbuild buildEngine/StatsQuery.');
    }
    if (typeof buildSystemJs !== 'function') {
        throw new Error('Failed to load @cocos/module-system build().');
    }
    if (typeof buildPolyfills !== 'function') {
        throw new Error('Failed to load @cocos/build-polyfills.');
    }

    await fs.ensureDir(staticDir);
    await fs.emptyDir(engineOutput);
    await Promise.all([
        fs.remove(path.join(staticDir, 'import-map.json')),
        fs.remove(path.join(staticDir, 'system.bundle.js')),
        fs.remove(path.join(staticDir, 'polyfills.bundle.js')),
    ]);

    const statsQuery = await StatsQuery.create(engineDir);
    const excluded = new Set(['gfx-webgpu', 'vendor-google']);
    // Some SDKs list optional worker features without shipping their native PAL.
    // Importing those units in the editor's aggregate cc module prevents every scene from loading.
    if (editor && !await fs.pathExists(path.join(engineDir, 'pal/worker/native'))) {
        excluded.add('worker');
        excluded.add('worker-pool');
    }
    const initialFeatures = statsQuery.getFeatures().filter(feature => !excluded.has(feature));
    const { selected: spineFeature, features } = selectSpineFeature(initialFeatures, options.spineFeature);

    console.log('-----------------------------------------------');
    console.log(` platform: ${getSimulatorRuntimeBuildPlatform()}`);
    console.log(` spine feature: ${spineFeature || 'none'}`);
    console.log(` features: ${features.join(',\n')}`);
    console.log('-----------------------------------------------');

    const build = (engine, units) => buildEngine({
        engine,
        out: engineOutput,
        moduleFormat: 'system',
        compress: false,
        targets: 'chrome 80',
        split: true,
        features: units,
        nativeCodeBundleMode: 'wasm',
        platform: getSimulatorRuntimeBuildPlatform(),
        mode: editor ? 'EDITOR' : 'PREVIEW',
        flags: {
            DEBUG: true,
            SERVER_MODE: false,
        },
    });

    const featureUnits = statsQuery.getUnitsOfFeatures(features);
    const importMap = buildImportMap(featureUnits);
    if (editor) {
        await withEditorExports(engineDir, statsQuery, async (staged, entries) => {
            await build(staged, [...features, 'pink-editor-exports']);
            for (const [id, unit] of Object.entries(entries)) importMap.imports[id] = './cocos-js/' + unit + '.js';
        });
        // The editor and project scripts must share the same JSB classes, including
        // features omitted from game previews (e.g. physics and primitive meshes).
        const source = statsQuery.evaluateIndexModuleSource(featureUnits, unit => 'cce:/internal/x/cc-fu/' + unit);
        const { code } = await buildEngine.transform(source, 'system');
        await fs.outputFile(path.join(engineOutput, 'scene-editor-cc.js'), code);
        const { BuiltinModuleProvider } = resolveModule('@cocos/lib-programming/dist/builtin-module-provider', engineDir).exports;
        const provider = await BuiltinModuleProvider.create({ format: 'systemjs' });
        await provider.addBuildTimeConstantsMod(statsQuery.constantManager.genCCEnvConstants({ mode: 'EDITOR', platform: getSimulatorRuntimeBuildPlatform(), flags: { DEBUG: true } }));
        await fs.outputFile(path.join(staticDir, 'builtin', 'cce.env.js'), provider.modules['cc/env']);
    } else await build(engineDir, features);
    await fs.writeFile(
        path.join(staticDir, 'import-map.json'),
        `${JSON.stringify(importMap, null, 2)}\n`,
        'utf8',
    );

    await buildPolyfills({
        debug: false,
        sourceMap: false,
        file: path.join(staticDir, 'polyfills.bundle.js'),
        coreJs: {
            modules: ['es.global-this'],
            blacklist: [],
        },
        asyncFunctions: true,
        fetch: true,
    });

    await buildSystemJs({
        out: path.join(staticDir, 'system.bundle.js'),
        minify: false,
        sourceMap: false,
        platform: getSystemJsPlatform(),
        editor: false,
    });

    console.log(`Simulator runtime prepared at: ${engineOutput}`);
    await require('./simulator-artifact').writeArtifactManifest(staticDir, engineDir, 'runtime');
    console.log(`Simulator static assets prepared at: ${staticDir}`);
}

if (require.main === module) {
    buildSimulatorRuntime(parseCliEnginePath(), {
        spineFeature: parseSimulatorSpineFeature(),
        editor: process.argv.includes('--scene-editor'),
    }).then(() => {
        // Build dependencies can leave handles active after all artifacts are written.
        process.stdout.write('', () => {
            process.stderr.write('', () => process.exit(0));
        });
    }).catch((error) => {
        console.error('[build-simulator-runtime] failed:', error);
        process.exit(1);
    });
}

module.exports = {
    buildSimulatorRuntime,
    buildSimulatorTsArtifacts: buildSimulatorRuntime,
    buildImportMap,
    getSimulatorStaticDir,
    getSimulatorRuntimeBuildPlatform,
    parseSimulatorSpineFeature,
    selectSpineFeature,
};
