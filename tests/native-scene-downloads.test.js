const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');

const renderer = join(__dirname, '../packages/native-scene-renderer');
const source = readFileSync(join(renderer, 'application.js'), 'utf8');
const origin = 'http://localhost:9250';

function editor({ fetch, files = new Set(), engine, runtime, editorExtends } = {}) {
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
    runInNewContext(source, {
        System, window, fetch, cce, URL, EditorExtends: editorExtends, __pinkSceneSend: line => messages.push(JSON.parse(line)),
        jsb: { fileUtils: { isFileExist: file => files.has(file) } },
    });
    const app = new Application();
    app.init(cc);
    const started = app.start();
    const load = (type, url, options = {}) => new Promise((resolve, reject) => {
        handlers[type](url, options, (err, value) => err ? reject(err) : resolve(value));
    });
    return { load, original, window, requireScript, started, cce, messages };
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
