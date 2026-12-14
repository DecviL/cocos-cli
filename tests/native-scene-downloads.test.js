const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');

const renderer = join(__dirname, '../packages/native-scene-renderer');
const source = readFileSync(join(renderer, 'application.js'), 'utf8');
const origin = 'http://localhost:9250';

function editor({ fetch, files = new Set(), engine, runtime, editorExtends, shared = false } = {}) {
    const original = jest.fn((url, options, done) => done(null, url));
    const handlers = { '.json': original, bundle: original };
    const downloader = { handlers, bundleVers: {}, register: (type, handler) => { handlers[type] = handler; } };
    const cc = { assetManager: { downloader }, path: require('node:path').posix, ...engine };
    const requireScript = jest.fn();
    const window = {
        WebEnv: { serverURL: origin, projectPath: 'C:\\project', libraryPaths: ['C:\\project\\library', 'D:\\engine\\library'] },
        Editor: { Message: {} },
        require: requireScript,
        eval: jest.fn(),
    };
    let Application;
    const System = {
        register: (_, declare) => {
            const module = declare((name, value) => { if (name === 'Application') Application = value; });
            module.setters[0](cc);
            module.execute();
        },
        resolve: id => id, set: () => {},
        // The native entry installs its downloaders before requesting the engine services.
        import: runtime ? async () => ({ createRuntime: () => runtime }) : () => new Promise(() => {}),
    };
    const cce = {}, messages = [];
    if (runtime) Object.assign(window.WebEnv, { capabilityIds: [], runtimeResourceBase: origin });
    if (shared) Object.assign(window.WebEnv, { deferredSceneOpen: true, sharedSceneHost: true });
    const context = {
        System, window, fetch, cce, URL, EditorExtends: editorExtends, __pinkSceneSend: line => messages.push(JSON.parse(line)),
        jsb: { fileUtils: { isFileExist: file => files.has(file) } },
    };
    runInNewContext(source, context);
    const app = new Application();
    app.init(cc);
    const started = app.start();
    const load = (type, url, options = {}) => new Promise((resolve, reject) => {
        handlers[type](url, options, (err, value) => err ? reject(err) : resolve(value));
    });
    return { load, original, window, requireScript, started, cce, messages, context };
}

it('provides Creator project paths before pipeline scripts run and keeps JSB file loading', () => {
    const { window, requireScript } = editor();
    const { Project } = window.Editor;
    expect(Project.path).toBe('C:/project');
    expect(window.require.cache).toBeDefined();
    const path = window.require('path');
    expect(path.join(Project.path, 'assets')).toBe('C:/project/assets');
    expect(window.require('node:path')).toBe(path);
    window.require('assets/main/index.js');
    expect(requireScript.mock.calls).toEqual([['assets/main/index.js']]);
});

it('registers newly attached JSB subtrees and preserves their index when reparented within the scene', () => {
    const indexed = new Map(), registrations = [];
    class Node {
        constructor(uuid, parent) { this.uuid = uuid; this.parent = parent; }
        isChildOf(root) { return this === root || Boolean(this.parent?.isChildOf(root)); }
        _registerIfAttached(attached) {
            registrations.push(attached);
            if (attached) indexed.set(this.uuid, this);
            else indexed.delete(this.uuid);
        }
        _onChildAdded() {}
        _onChildRemoved() {}
    }
    const root = new Node('root'), parent = new Node('parent', root), child = new Node('child', root);
    editor({ engine: { Node, director: { getScene: () => root } }, editorExtends: { Node: { getNode: uuid => indexed.get(uuid) } } });
    root._onChildAdded(child);
    child.parent = parent;
    root._onChildRemoved(child);
    parent._onChildAdded(child);
    child.parent = null;
    parent._onChildRemoved(child);
    expect(registrations).toEqual([true, false]);
});

it('preserves the project pipeline selection for the native editor camera', async () => {
    const director = new EventEmitter();
    const camera = { cameraUsage: 2, usePostProcess: true, pipeline: '' };
    const Service = { Camera: { camera: { camera } }, Engine: { repaintInEditMode: jest.fn() } };
    class PostProcessBuilder {
        pipelines = new Map([
            ['default', [{ enableInAllEditorCamera: true }]],
            ['custom', [{ enableInAllEditorCamera: false }]],
        ]);
        getCameraPasses() { return this.pipelines.get('custom'); }
    }
    const { started, cce, messages } = editor({
        engine: {
            physics: { selector: { switchTo() {} } }, Game: {}, game: { init() {}, once() {} },
            director, Director: { EVENT_AFTER_RENDER: 'render' }, renderer: { scene: { CameraUsage: { SCENE_VIEW: 2 } } },
            macro: {}, rendering: { getCustomPipeline: () => new PostProcessBuilder() }, postProcess: { PostProcessBuilder },
        },
        fetch: async () => ({ ok: true, json: async () => [] }),
        runtime: { Service, nativeScene: { open() {} } },
    });
    await started;
    expect(messages).toEqual([{ ready: true }]);
    expect(cce.Camera).toBe(Service.Camera);
    director.emit('render');
    expect(camera.pipeline).toBe('');
});

it('draws a resized view before restoring the focused scene and pauses only when hidden', async () => {
    const frames = [];
    const director = {
        getScene() { return this._scene; },
        runSceneImmediate(scene) { this._scene = scene; },
    };
    const Editor = {
        open(uuid) {
            this.currentEditorUuid = uuid;
            director.runSceneImmediate({ uuid, _activate() {} });
        },
        getCurrentEditorUuid() { return this.currentEditorUuid; },
        emit() {}, invalidateEditorSession() {},
    };
    const Engine = {
        resume: jest.fn(), forceRepaintInEditMode: jest.fn(),
        tickInEditMode() { frames.push([director.getScene().uuid, messages.at(-1).frameView]); },
    };
    const Undo = {
        _undoMgr: {}, _createSceneSnapshotAdapter() {}, isDirty: () => false,
        hasActiveRecording: () => false, isGroupActive: () => false, isApplying: () => false,
    };
    const nativeScene = { open: uuid => Editor.open(uuid), dispatch: jest.fn(), dispose() {}, pause: jest.fn() };
    const { started, context, messages } = editor({
        shared: true,
        engine: { director, physics: { selector: { switchTo() {} } }, Game: {}, game: { init() {}, once() {} } },
        fetch: async () => ({ ok: true, json: async () => [] }),
        editorExtends: { Node: { clear() {} }, Component: { clear() {} } },
        runtime: { nativeScene, Service: {
            Editor, Engine, Undo, Gizmo: {}, Animation: { queryState: () => ({ active: false }) },
            Selection: { clear() {}, query: () => [] }, Camera: { getCurCameraInfo() {}, focus() {} },
        } },
    });
    await started;
    const send = (id, method, view, params) => context.__pinkSceneReceive(JSON.stringify({ id, method, params: { view, ...params } }));
    send(1, 'shared-open', 'left', { scene: 'A' });
    send(2, 'shared-open', 'right', { scene: 'B' });
    send(3, 'shared-show', 'left', { drawNow: true });
    send(4, 'shared-show', 'right');
    send(5, 'shared-hide', 'right');
    send(6, 'shared-show', 'right', { cameraScreen: { width: 640, height: 480 } });
    await new Promise(resolve => setImmediate(resolve));
    expect(messages.filter(message => message.id)).toEqual([1, 2, 3, 4, 5, 6].map(id => ({ id })));
    expect(frames).toEqual([['A', 'left']]);
    expect(director.getScene().uuid).toBe('B');
    expect(nativeScene.pause).toHaveBeenCalledTimes(2); // Initial standby and explicit hide.
    expect(Engine.resume).toHaveBeenCalledTimes(1);
    expect(nativeScene.dispatch).toHaveBeenLastCalledWith({ method: 'camera-screen', params: { width: 640, height: 480 } });
});

it('reads the current library file in mount order and retains the server transport for other URLs', async () => {
    const tail = 'ab/ab123@mesh.json';
    const files = new Set(['C:/project/library/' + tail, 'D:/engine/library/' + tail]);
    const { load } = editor({ files });
    const url = origin + '/sim-assets/' + tail;
    expect(await load('.json', url)).toBe('C:/project/library/' + tail);
    expect(await load('.json', url, { onFileProgress: jest.fn() })).toBe(url);
    files.delete('C:/project/library/' + tail);
    expect(await load('.json', origin + '/scene-editor/assets/main/import/' + tail)).toBe('D:/engine/library/' + tail);
    files.clear();
    expect(await load('.json', url)).toBe(url);
    files.add('C:/project/library/' + tail);
    files.add('C:/project/library/ab/../../other.json');
    for (const other of ['https://example.org/sim-assets/' + tail, origin + '/SIM-ASSETS/' + tail, origin + '/sim-assets/ab/../../other.json']) {
        expect(await load('.json', other)).toBe(other);
    }
});

it('reloads generated bundle metadata, retries a failed entry script, and delegates versioned bundles to JSB', async () => {
    let revision = 0;
    let scriptAttempts = 0;
    const fetch = jest.fn(async url => {
        if (url.endsWith('/cc.config.json')) return { ok: true, json: async () => ({ revision: ++revision, hasPreloadScript: true }) };
        return { ok: ++scriptAttempts > 1, status: 503, text: async () => 'entry' };
    });
    const { load, window } = editor({ fetch });
    const bundle = origin + '/scene-editor/assets/resources';
    await expect(load('bundle', bundle)).rejects.toThrow('503');
    const [a, b] = await Promise.all([load('bundle', bundle), load('bundle', bundle)]);
    expect(a.base).toBe(bundle + '/');
    expect(b.revision).toBeGreaterThan(a.revision);
    expect(window.eval).toHaveBeenCalledTimes(1);
    expect(scriptAttempts).toBe(2);
    expect(await load('bundle', bundle, { version: 'abc' })).toBe(bundle);
});

it('evaluates native System modules from the selected SDK and leaves other files to JSB require', () => {
    const sdkFile = 'D:/SDK/bin/native-scene-editor/src/cocos-js/scene-editor-cc.js';
    const window = { eval: jest.fn() };
    const requireScript = jest.fn();
    const files = { 'pink-native-session.json': JSON.stringify({ enginePath: 'D:\\SDK' }), [sdkFile]: 'System.register([])' };
    class Element { remove() {} }
    runInNewContext(readFileSync(join(renderer, 'editor-preload.js'), 'utf8'), {
        window, require: requireScript, document: { createElement: () => new Element() },
        jsb: { fileUtils: { getStringFromFile: path => files[path] } },
    });
    window.__pinkSceneLoadModule('src/cocos-js/scene-editor-cc.js');
    expect(window.eval).toHaveBeenCalledWith('System.register([])\n//# sourceURL=' + sdkFile);
    window.__pinkSceneLoadModule('src/application.js');
    window.__pinkSceneLoadModule('src/cocos-js/player-only.js');
    expect(requireScript.mock.calls).toEqual([['src/application.js'], ['src/cocos-js/player-only.js']]);
});
