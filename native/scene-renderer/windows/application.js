// JSB and the Web scene share the CLI's editor services, serialization, selection and gizmos.
System.register(['./cocos-js/scene-editor-cc.js'], function (exports) {
    'use strict';
    let editorCC;
    const send = message => globalThis.__pinkSceneSend(JSON.stringify(message));
    const emit = (event, data) => send({ event, data });
    let scene;
    let cameraScreen;
    let lastInputError = '';

    function toolbarState() {
        const { Gizmo: gizmo, Camera: camera, SceneView: view } = scene;
        const tool = gizmo.transformToolData;
        return {
            is2D: gizmo.is2D, isViewMode: gizmo.isViewMode, toolName: tool.toolName, pivot: tool.pivot, coordinate: tool.coordinate,
            light: view.querySceneLightOn(), camera: camera.queryConfig(), grid: camera.isGridVisible(),
            gizmos: gizmo.queryToolsVisibility3d(), icon: gizmo.isIconGizmo3D(), iconSize: gizmo.queryIconGizmoSize(),
            gridColor: gizmo.queryGridColor(), origin2D: gizmo.queryOriginAxes2D(), origin3D: gizmo.queryOriginAxes3D(),
            snap: gizmo.queryTransformSnapConfigs(), rectSnap: gizmo.queryRectSnapConfig(),
        };
    }

    const controls = {
        Gizmo: ['changeTool', 'setPivot', 'setCoordinate', 'setToolsVisibility3d', 'setIconGizmo3D', 'setIconGizmoSize',
            'setGridColor', 'setOriginAxes2D', 'setOriginAxes3D', 'setTransformSnapConfigs', 'setRectSnapConfig'],
        Camera: ['updateConfig', 'resetCameraProperty', 'zoomReset', 'setGridVisible'],
        SceneView: ['setSceneLightOn'], Engine: ['changeDebugOption', 'repaintInEditMode'],
    };
    async function control({ service, method, args }) {
        if (service === 'Camera' && method === 'setDimension') {
            scene.Gizmo.is2D = args[0] === true;
        } else {
            if (!Object.hasOwn(controls, service) || !controls[service].includes(method)) throw Error('Unknown scene control: ' + method);
            await scene[service][method](...args);
        }
        await scene.Engine.repaintInEditMode();
        return toolbarState();
    }

    const mouseTypes = { down: 'mousedown', move: 'mousemove', up: 'mouseup', cancel: 'mouseup', wheel: 'mousewheel', dblclick: 'dblclick' };
    let lastX = 0, lastY = 0;
    function pointer(p) {
        const x = p.x * p.width, y = p.y * p.height;
        const scaleX = p.cssWidth > 0 ? p.width / p.cssWidth : 1;
        const scaleY = p.cssHeight > 0 ? p.height / p.cssHeight : 1;
        const deltaX = (p.deltaX || 0) * scaleX, deltaY = (p.deltaY || 0) * scaleY;
        // Operation commits its gizmo transaction on the button being released.
        // DOM buttons already excludes that button by the time pointerup is sent.
        const released = p.phase === 'up' || p.phase === 'cancel';
        scene.Operation.emitMouseEvent(mouseTypes[p.phase], {
            ...p, x, y, clientX: x / scaleX, clientY: y / scaleY, deltaX, deltaY, wheelDeltaX: -deltaX, wheelDeltaY: -deltaY,
            moveDeltaX: p.phase === 'down' ? 0 : x - lastX, moveDeltaY: p.phase === 'down' ? 0 : y - lastY,
            leftButton: released ? p.button === 0 : Boolean(p.buttons & 1),
            middleButton: released ? p.button === 1 : Boolean(p.buttons & 4),
            rightButton: released ? p.button === 2 : Boolean(p.buttons & 2),
        });
        lastX = x;
        lastY = y;
        scene.Engine.repaintInEditMode();
    }

    async function query(params) {
        const get = async path => {
            if (params.kind === 'component') return scene.Component.query({ path });
            const node = await scene.Node.query({ ...params, path });
            return node || (params.kind === 'node' ? null : scene.Component.query({ path }));
        };
        return Array.isArray(params.path) ? Promise.all(params.path.map(get)) : get(params.path);
    }

    const methods = {
        node: { 'set-property': 'setProperty', 'get-path-by-uuid': 'getPathByUuid',
            'preview-set-property': 'previewSetProperty', 'commit-preview-set-property': 'commitPreviewSetProperty',
            'cancel-preview-set-property': 'cancelPreviewSetProperty', 'set-parent': 'setParent', reorder: 'reorder',
            'create-by-asset': 'createByAsset', 'create-by-type': 'createByType', delete: 'delete' },
        component: { 'set-property': 'setProperty', add: 'add', remove: 'remove', reset: 'reset', 'query-all': 'queryComponents',
            'query-all-names': 'queryAll', 'query-classes': 'queryClasses', 'query-functions': 'queryFunctionOfNode' },
        undo: { undo: 'undo', 'can-undo': 'canUndo', 'is-dirty': 'isDirty', 'end-recording': 'endRecording', 'cancel-recording': 'cancelRecording',
            'begin-group': 'beginGroup', 'end-group': 'endGroup', 'cancel-group': 'cancelGroup', 'is-group-active': 'isGroupActive' },
        redo: { redo: 'redo', 'can-redo': 'canRedo' },
        animation: { 'query-state': 'queryState' }, editor: { 'query-serialized-scene': 'querySceneSerializedData' },
    };
    const services = { node: 'Node', component: 'Component', undo: 'Undo', redo: 'Undo', animation: 'Animation', editor: 'Editor' };
    async function invoke({ target, method, params }) {
        if (target === 'node' && method === 'query-tree') return scene.Node.queryNodeTree(params || {});
        if (target === 'node' && method === 'query') return query(params);
        if (target === 'selection') {
            if (method === 'query') return scene.Selection.query();
            if (method === 'clear') return scene.Selection.clear();
            if (method === 'select' || method === 'deselect') {
                for (const path of [].concat(params.path)) scene.Selection[method === 'select' ? 'select' : 'unselect'](path);
                return;
            }
        }
        if (target === 'camera' && method === 'focus') {
            const paths = params?.path ?? scene.Selection.query();
            const nodes = await query({ path: [].concat(paths), kind: 'node', includeComponents: false, includeChildren: false });
            scene.Camera.focus(nodes.filter(Boolean).map(n => n.uuid.value));
            return;
        }
        if (target === 'undo' && method === 'begin-recording') return scene.Undo.beginRecording(params.uuids, params.options);
        if (!Object.hasOwn(methods, target) || !Object.hasOwn(methods[target], method)) throw Error('Unsupported native scene command: ' + target + '.' + method);
        const service = scene[services[target]];
        const result = await service[methods[target][method]](target === 'component' && method === 'query-functions' ? params.path : params);
        if (method === 'set-property' && !result) throw Error('Unable to set ' + params.path);
        return result;
    }

    function forwardEvents(events) {
        const listen = (name, fn) => events.on(name, fn);
        listen('selection:select', path => emit('scene:node-selected', { path }));
        listen('selection:unselect', path => emit('scene:node-deselected', { path }));
        listen('selection:clear', () => emit('scene:selection-cleared'));
        for (const name of ['dirty:changed', 'editor:save', 'editor:reload', 'animation:state-changed', 'camera:mode-change']) {
            listen(name, data => emit(name, data));
        }
        for (const name of ['gizmo:tool-changed', 'gizmo:coordinate-changed', 'gizmo:pivot-changed', 'scene:dimension-changed', 'scene-view:light-changed']) {
            listen(name, () => emit('native:toolbar-state', toolbarState()));
        }
        // Coalesce a drag to one Inspector refresh per node per frame.
        const updates = new Map();
        let timer;
        function changed(node, options = {}, componentChange = false) {
            const path = node && scene.Node.getPathByUuid(node.uuid);
            if (!path) return;
            const { type, propPath, source, index } = options;
            // A transform only needs node fields. If this batch also changed a
            // component, keep the full dump even when a later event is a rotation.
            const partial = !componentChange && type === 'transform-changed' && updates.get(path)?.partial !== false;
            updates.set(path, { type, propPath, source, index, partial });
            if (timer !== undefined) return;
            timer = setTimeout(async () => {
                timer = undefined;
                const pending = [...updates];
                updates.clear();
                for (const [path, change] of pending) {
                    const node = await scene.Node.query({ path, includeChildren: false, includeComponents: !change.partial });
                    if (node) emit('node:change', { node, change });
                }
            }, 16);
        }
        listen('node:change', changed);
        listen('component:set-property', (component, options) => changed(component.node, options, true));
        for (const name of ['node:added', 'node:removed', 'component:added', 'component:removed']) listen(name, () => emit(name));
    }

    async function receive(line) {
        const { id, method, params } = JSON.parse(line);
        try {
            let value;
            switch (method) {
                case 'scene:invoke': value = await invoke(params); break;
                case 'control': value = await control(params); break;
                case 'camera-screen':
                    cameraScreen = params;
                    if (scene.Camera.is2D) scene.Camera.controller2D.onResize();
                    break;
                case 'pointer': pointer(params); break;
                case 'key': scene.Operation.dispatch(params.type, params); scene.Engine.repaintInEditMode(); break;
                case 'save': await scene.Editor.save({}); break;
                default: throw Error('Unknown native scene operation ' + method);
            }
            if (id) send({ id, value });
        } catch (error) {
            if (id) send({ id, error: String(error) });
            else if (String(error) !== lastInputError) {
                lastInputError = String(error);
                send({ diagnostic: String(error.stack || error) });
            }
        }
    }

    async function openScene(uuid) {
        const camera = scene.Camera;
        // Editor.open starts camera restoration in its editor:open listener. Wait
        // for that same restoration before accepting toolbar input or focus requests.
        const restore = camera._restoreCameraView;
        let cameraReady;
        if (restore) camera._restoreCameraView = function (...args) {
            cameraReady = restore.apply(this, args);
            return cameraReady;
        };
        try {
            await scene.Engine.syncDesignResolution();
            await scene.Editor.open({ urlOrUUID: uuid });
            await cameraReady;
        } finally {
            if (restore) delete camera._restoreCameraView;
        }
        camera.defaultFocus(scene.Editor.getCurrentEditorUuid?.() || uuid);
    }

    class Application {
        init(cc) { this.cc = cc; }
        async start() {
            try {
                const env = window.WebEnv, cc = this.cc, loader = globalThis.System;
                const load = async id => {
                    try { return await loader.import(id); } finally { globalThis.System = loader; }
                };
                await load('cocos-cli/browser/engine/polyfill');
                const selector = cc.physics.selector;
                const { selector: selector2D } = await load('cce:/internal/x/cc-fu/physics-2d-framework');
                const response = await fetch(env.serverURL + '/scripting/engine/modules');
                if (!response.ok) throw Error('Cannot load project engine modules: ' + response.status);
                const features = await response.json();
                const backend2D = features.some(id => id.startsWith('physics-2d-box2d')) ? 'box2d-jsb' : 'builtin';
                // All editor features are present. Select a native 2D backend before
                // PhysicsSystem2D creates its world, independently of registration order.
                cc.game.once(cc.Game.EVENT_PRE_SUBSYSTEM_INIT, () => {
                    selector.register('builtin', selector.backend.builtin);
                    selector2D.register(backend2D, selector2D.backend[backend2D]);
                });
                // The player runtime's web Bullet WASM backend has no implementation in JSB.
                // The editor uses the built-in collision world and keeps simulation disabled.
                const switchPhysics = selector.switchTo.bind(selector);
                selector.switchTo = name => switchPhysics(name === 'bullet' ? 'builtin' : name);
                const init = cc.game.init.bind(cc.game);
                cc.game.init = async options => {
                    options.settingsPath = 'src/settings.json';
                    // The native platform pumps input and editor draws at this rate.
                    // Match the scene editor tick even when the game preview targets 30 fps.
                    options.overrideSettings.screen = { ...options.overrideSettings.screen, frameRate: 60 };
                    Object.assign(options.overrideSettings.assets, { server: '', remoteBundles: [],
                        importBase: env.serverURL + '/sim-assets', nativeBase: env.serverURL + '/sim-assets' });
                    const result = await init(options);
                    // Pipeline constructors subscribe to root.pipelineEvent. Load the
                    // project's real pipeline and scripts after creating Root, before game.run.
                    await load('cce:/internal/x/prerequisite-imports');
                    return result;
                };
                await load('cocos-cli/browser/scene');
                const modules = {};
                for (const id of env.capabilityIds) {
                    const ns = await load(id);
                    modules[id.slice('cocos-cli/browser/'.length)] = ns.default || ns;
                }
                const bundle = await load(new URL('scene-bundle.js', env.runtimeResourceBase).href);
                const runtime = await bundle.createRuntime({ apiVersion: 1, identity: loader, modules, environment: env }, { backendBaseUrl: env.serverURL, mode: 'host' });
                scene = runtime.Service;
                // Web stores 2D zoom in screen-buffer pixels. Keep the same logical
                // grid while the native framebuffer and input use the actual panel.
                cameraScreen = env.cameraScreen;
                const camera2D = scene.Camera.controller2D;
                const resizeCamera = camera2D.onResize.bind(camera2D);
                camera2D.onResize = size => resizeCamera(cameraScreen ?? size);
                scene.Engine.resume();
                await openScene(env.scene);
                forwardEvents(runtime.events);
                globalThis.__pinkSceneReceive = receive;
                await scene.Engine.repaintInEditMode();
                emit('native:toolbar-state', toolbarState());
                send({ ready: true });
            } catch (error) {
                const cause = error.errors?.[0] || error;
                send({ fatal: String(cause) + (cause.cause ? ' — ' + cause.cause : '') });
            }
        }
    }
    return {
        setters: [module => { editorCC = module; }],
        execute() {
            // main.js imports this entry before cc. Both bare and project-scoped cc
            // imports resolve to the pack's cc URL in this native-only loader.
            System.set(System.resolve('cc'), editorCC);
            exports('Application', Application);
        },
    };
});
