'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { test } = require('node:test');
const { resolveEngineDir } = require('../build-simulator');

// Runs inside the real JSB host. One draw must produce two independently
// fogged images, without a second tick or a project server.
async function renderPair() {
    window.self = window;
    window.location.href = 'http://127.0.0.1/';
    require('src/system.bundle.js');
    require('src/polyfills.bundle.js');
    const read = file => JSON.parse(jsb.fileUtils.getStringFromFile(file));
    const send = message => globalThis.__pinkSceneSend(JSON.stringify(message));
    System.warmup({
        importMapList: [{ location: './src/import-map.json', map: read('src/import-map.json') }],
        defaultHandler: url => window.__pinkSceneLoadModule(url.replace(/^\//, '')),
    });
    const cc = await System.import('cce:/internal/x/cc-fu/base');
    await System.import('cce:/internal/x/cc-fu/2d');
    await System.import('cce:/internal/x/cc-fu/legacy-pipeline');
    require('jsb-adapter/engine-adapter.js');
    cc.cclegacy.engine ??= new cc.EventTarget();
    await cc.game.init({ settingsPath: 'src/settings.json', overrideSettings: {} });
    const shapes = await System.import('cce:/internal/x/cc-fu/3d');
    const assets = window.WebEnv.enginePath + '/editor/';
    const { uuid } = read(assets + 'assets/effects/builtin-unlit.effect.meta');
    const effect = cc.deserialize(read(assets + 'library/' + uuid.slice(0, 2) + '/' + uuid + '.json'));
    effect.onLoaded();
    function makeScene(name, width, color) {
        const scene = new cc.Scene(name);
        const node = new cc.Node('Camera');
        scene.addChild(node);
        node.setPosition(0, 0, 3);
        const camera = node.addComponent(cc.Camera);
        const target = new cc.RenderTexture();
        target.reset({ width, height: 64 });
        camera.targetTexture = target;
        camera.visibility = 0xFFFFFFFF;
        camera.clearColor = new cc.Color(0, 0, 0, 255);
        const triangle = new cc.Node('Triangle');
        scene.addChild(triangle);
        const renderer = triangle.addComponent(shapes.MeshRenderer);
        const material = new cc.Material();
        material.initialize({ effectAsset: effect });
        renderer.sharedMaterials = [material];
        renderer.mesh = shapes.utils.createMesh({
            positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0],
            normals: [0, 0, 1, 0, 0, 1, 0, 0, 1],
            uvs: [0, 0, 1, 0, 0.5, 1], indices: [0, 1, 2, 2, 1, 0],
        });
        scene._load();
        cc.director.root.selectRenderScene(scene.renderScene);
        Object.assign(scene.globals.fog, { type: 0, fogStart: 0.1, fogEnd: 1, enabled: true, fogColor: color });
        scene._activate(true);
        return { scene, target, data: cc.director.root.pipeline.pipelineSceneData };
    }
    const left = makeScene('left', 96, new cc.Color(0, 0, 255, 255));
    const right = makeScene('right', 128, new cc.Color(0, 255, 0, 255));
    globalThis.__pinkSceneReceive = line => {
        const ids = JSON.parse(line).views;
        globalThis.__pinkSetSceneTarget(ids[0], left.target.window);
        globalThis.__pinkSetSceneTarget(ids[1], right.target.window);
        cc.director.root.frameMove(1 / 60);
        const pixels = [left, right].map(({ target }) => Array.from(target.readPixels(target.width / 2, 32, 1, 1)));
        send({ pixels, independent: left.data !== right.data });
    };
    send({ ready: true });
}

test('one native frame exports both scene targets with isolated pipeline data', {
    skip: process.platform !== 'win32' || !process.env.PINK_SCENE_ANGLE_DIR,
    timeout: 30000,
}, async t => {
    const engine = resolveEngineDir(process.env.COCOS_ENGINE_PATH);
    const sdk = path.join(engine, 'bin/native-scene-editor');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pink-scene-frames-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
    const write = (file, value) => fs.writeFileSync(path.join(dir, file), JSON.stringify(value));
    fs.mkdirSync(path.join(dir, 'src'));
    fs.mkdirSync(path.join(dir, 'jsb-adapter'));
    for (const name of ['engine-adapter.js', 'web-adapter.js']) {
        fs.copyFileSync(path.join(engine, 'bin/adapter/native', name), path.join(dir, 'jsb-adapter', name));
    }
    for (const name of ['system.bundle.js', 'polyfills.bundle.js', 'import-map.json']) {
        fs.copyFileSync(path.join(sdk, 'src', name), path.join(dir, 'src', name));
    }
    fs.copyFileSync(path.join(sdk, 'pink-editor-preload.js'), path.join(dir, 'pink-editor-preload.js'));
    write('pink-native-session.json', { enginePath: engine.replaceAll('\\', '/'), projectPath: dir });
    write('src/settings.json', { engine: { builtinAssets: null }, rendering: { customPipeline: false }, splashScreen: { totalTime: 0 } });
    fs.writeFileSync(path.join(dir, 'main.js'), `(${renderPair})().catch(error => __pinkSceneSend(JSON.stringify({ error: String(error.stack || error) })));`);
    const child = spawn(path.join(engine, 'native/simulator/Release/PinKSceneHost.exe'), [], {
        cwd: dir, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore', 'pipe'], signal: t.signal,
    });
    const views = ['10000000-0000-0000-0000-000000000000', '20000000-0000-0000-0000-000000000000'];
    const frames = [];
    const exited = once(child, 'close');
    try {
        for await (const line of createInterface({ input: child.stdio[3] })) {
            const message = JSON.parse(line.replace(/^editor /, ''));
            if (message.error) assert.fail(message.error);
            if (message.ready) {
                for (const view of views) child.stdin.write('view ' + view + '\n');
                child.stdin.write(JSON.stringify({ views }) + '\n');
            }
            if (message.type === 'frame') frames.push(message);
            if (!message.pixels) continue;
            assert.equal(message.independent, true);
            const [blue, green] = message.pixels;
            assert.ok(blue[2] > 200 && blue[1] === 0 && green[1] > 200 && green[2] === 0);
            frames.sort((a, b) => a.width - b.width);
            assert.deepEqual(frames.map(frame => frame.view), views);
            assert.equal(frames[0].frame, frames[1].frame);
            assert.ok(frames[0].frame > 0);
            assert.notEqual(frames[0].handle, frames[1].handle);
            return;
        }
        assert.fail('Native host exited before reporting pixels');
    } finally {
        child.kill();
        await exited;
    }
});
