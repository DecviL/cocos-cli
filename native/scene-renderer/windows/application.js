// JSB entry loaded by the project's native SystemJS bootstrap.
System.register([], function (exports) {
    'use strict';
    let cc, scene, selected, drag, selectionCamera;
    let cameras = [];
    const items = new Map();
    const byNode = new Map();
    const byUuid = new Map();
    const changes = new Map();
    const send = message => globalThis.__pinkSceneSend(JSON.stringify(message));
    const event = (name, data) => send({ event: name, data });
    const xyz = v => ({ x: v.x, y: v.y, z: v.z });
    const prefab = { state: 0, isUnwrappable: false, isRevertable: false, isApplicable: false, isAddedChild: false, isNested: false, assetUuid: '' };

    function indexNode(node, records, index, path) {
        const source = records[index];
        const editable = source?.__type__ === 'cc.Node' && source._name === node.name && typeof source._id === 'string' && source._id && source._lpos;
        const sourceId = editable || node === scene ? source?._id : undefined;
        const item = { node, index: editable ? index : undefined, path, uuid: sourceId || node.uuid };
        items.set(path, item);
        byNode.set(node, item);
        byUuid.set(item.uuid, item);
        const names = new Map();
        node.children.forEach((child, i) => {
            const count = names.get(child.name) || 0;
            names.set(child.name, count + 1);
            const suffix = count ? '[' + count + ']' : '';
            indexNode(child, records, source?._children?.[i]?.__id__, (path === '/' ? '' : path) + '/' + child.name + suffix);
        });
    }

    function tree(item) {
        const { node, path, uuid } = item;
        return { name: node.name, uuid, path, parent: byNode.get(node.parent)?.uuid || '',
            active: node.active, locked: false, readonly: false, type: node === scene ? 'cc.Scene' : 'cc.Node',
            isScene: node === scene, prefab, children: node.children.filter(n => byNode.has(n)).map(n => tree(byNode.get(n))),
            components: node.components.map(c => ({ type: cc.js.getClassName(c), value: c.uuid, extends: [], isCustom: !cc.js.getClassName(c).startsWith('cc.') })) };
    }

    function dump(item) {
        const { node, path, uuid } = item;
        const property = (name, type, value) => ({ name, path: name, type, value, visible: true, readonly: true });
        return { path, __type__: node === scene ? 'cc.Scene' : 'cc.Node', __comps__: [],
            name: property('name', 'String', node.name), uuid: property('uuid', 'String', uuid),
            active: property('active', 'Boolean', node.active), locked: property('locked', 'Boolean', false),
            position: property('position', 'cc.Vec3', xyz(node.position)), rotation: property('rotation', 'cc.Vec3', xyz(node.eulerAngles)),
            scale: property('scale', 'cc.Vec3', xyz(node.scale)), layer: property('layer', 'Number', node.layer),
            mobility: property('mobility', 'Number', node.mobility || 0), parent: property('parent', 'cc.Node', byNode.get(node.parent)?.uuid || ''),
            children: node.children.filter(n => byNode.has(n)).map(n => property('children', 'cc.Node', byNode.get(n).uuid)) };
    }

    function select(item) {
        if (selected === item) return;
        if (selected) event('scene:node-deselected', { path: selected.path });
        selected = item;
        if (item) event('scene:node-selected', { path: item.path });
        else event('scene:selection-cleared');
    }

    function cameraFor(node) {
        return cameras.find(c => c.enabledInHierarchy && c.camera && (c.visibility & node.layer));
    }

    function pick(x, y) {
        const entries = [...byNode.values()].reverse();
        for (const item of entries) {
            const node = item.node;
            const ui = node.activeInHierarchy && cc.UITransform && node.getComponent(cc.UITransform);
            const camera = ui && cameraFor(node);
            if (camera && !node.getComponent(cc.Canvas) && ui.hitTest(new cc.Vec2(x, y), camera.camera.systemWindowId)) return item;
        }
        let nearest, distance = Infinity;
        for (const item of entries) {
            const renderer = cc.MeshRenderer && item.node.getComponent(cc.MeshRenderer);
            const bounds = renderer?.enabledInHierarchy && renderer.model?.worldBounds;
            const camera = bounds && cameraFor(item.node);
            if (!camera) continue;
            const ray = camera.screenPointToRay(x, y);
            let t = cc.geometry.intersect.rayAABB(ray, bounds);
            if (t > 0 && typeof cc.geometry.intersect.rayModel === 'function' &&
                renderer.model.subModels?.every(sub => sub.subMesh?.geometricInfo?.positions?.length)) {
                t = cc.geometry.intersect.rayModel(ray, renderer.model, {
                    distance: Infinity, doubleSided: true, mode: cc.geometry.ERaycastMode.CLOSEST,
                });
            }
            if (t > 0 && t < distance) { nearest = item; distance = t; }
        }
        return nearest;
    }

    function changePosition(item, world) {
        item.node.setWorldPosition(world);
        const value = xyz(item.node.position);
        changes.set(item.index, { index: item.index, uuid: item.uuid, value });
        event('node:change', { node: dump(item), change: { propPath: 'position', source: 'gizmo' } });
        event('dirty:changed', true);
    }

    function handles(camera, position) {
        const center = camera.worldToScreen(position);
        const directions = [[cc.Vec3.UNIT_X, cc.Color.RED], [cc.Vec3.UNIT_Y, cc.Color.GREEN], [cc.Vec3.UNIT_Z, cc.Color.BLUE]];
        const result = [];
        for (const [axis, color] of directions) {
            const point = camera.worldToScreen(position.clone().add(axis));
            const dx = point.x - center.x, dy = point.y - center.y;
            const length = Math.hypot(dx, dy);
            if (length > 0.1) result.push({ center, axis, color, dx: dx / length, dy: dy / length });
        }
        return result;
    }

    // Intersect the pointer ray with the plane through the selected node. Camera
    // projection depth is nonlinear and cannot be passed to screenToWorld as distance.
    function onDragPlane(ray, start, normal) {
        const denominator = cc.Vec3.dot(ray.d, normal);
        if (Math.abs(denominator) < 1e-6) return null;
        const t = cc.Vec3.dot(start.clone().subtract(ray.o), normal) / denominator;
        return ray.o.clone().add(ray.d.clone().multiplyScalar(t));
    }

    function onDragAxis(ray, start, axis) {
        const v = ray.d, delta = start.clone().subtract(ray.o);
        const uv = cc.Vec3.dot(axis, v), vv = cc.Vec3.dot(v, v);
        const denominator = vv - uv * uv;
        if (denominator < 1e-6) return null;
        return (uv * cc.Vec3.dot(v, delta) - vv * cc.Vec3.dot(axis, delta)) / denominator;
    }

    function pointer(p) {
        const camera = selectionCamera;
        const width = p.width || cc.screen.windowSize.width, height = p.height || cc.screen.windowSize.height;
        const x = p.x * width, y = (1 - p.y) * height;
        if (p.phase === 'down') {
            const hit = pick(x, y);
            const currentCamera = selected && cameraFor(selected.node);
            const axis = currentCamera && handles(currentCamera, selected.node.worldPosition).find(h => {
                const dx = x - h.center.x, dy = y - h.center.y;
                const along = dx * h.dx + dy * h.dy;
                return along >= 7 && along <= 58 && Math.abs(dx * h.dy - dy * h.dx) < 6;
            })?.axis;
            if (!axis) select(hit);
            selectionCamera = selected && cameraFor(selected.node);
            drag = undefined;
            if (selectionCamera && Number.isInteger(selected.index) && selected.node !== scene) {
                const start = selected.node.worldPosition.clone();
                const ray = selectionCamera.screenPointToRay(x, y);
                const normal = selectionCamera.node.forward.clone();
                const origin = axis ? onDragAxis(ray, start, axis) : onDragPlane(ray, start, normal);
                if (origin !== null) drag = { start, origin, normal, x, y, axis, previous: changes.get(selected.index) };
            }
        } else if (p.phase === 'move' && drag && selected && camera) {
            if (Math.abs(drag.x-x) + Math.abs(drag.y-y) < 2 && !drag.moved) return;
            drag.moved = true;
            const ray = camera.screenPointToRay(x, y);
            if (drag.axis) {
                const end = onDragAxis(ray, drag.start, drag.axis);
                if (end !== null) changePosition(selected, drag.start.clone().add(drag.axis.clone().multiplyScalar(end - drag.origin)));
            } else {
                const end = onDragPlane(ray, drag.start, drag.normal);
                if (end) changePosition(selected, end.subtract(drag.origin).add(drag.start));
            }
        } else if (p.phase === 'up' || p.phase === 'cancel') {
            if (p.phase === 'cancel' && drag?.moved && selected) {
                selected.node.setWorldPosition(drag.start);
                if (drag.previous) changes.set(selected.index, drag.previous);
                else changes.delete(selected.index);
                event('node:change', { node: dump(selected), change: { propPath: 'position', source: 'gizmo' } });
                event('dirty:changed', changes.size > 0);
            }
            drag = undefined;
        }
    }

    function invoke(target, method, params) {
        const item = items.get(params?.path || '/');
        if (target === 'animation' && method === 'query-state') {
            return { active: false, editorType: 'scene', mode: 'general', rootUuid: '', rootPath: '', clipUuid: '',
                time: 0, playState: 'stop', dirty: false, sceneDirty: changes.size > 0,
                selection: selected ? [selected.path] : [], restoreSelectionOnExit: true };
        }
        if (target === 'node' && method === 'query-tree') return item ? tree(item) : null;
        if (target === 'node' && method === 'query') {
            if (Array.isArray(params?.path)) return params.path.map(path => items.has(path) ? dump(items.get(path)) : null);
            return item ? dump(item) : null;
        }
        if (target === 'node' && method === 'get-path-by-uuid') return byUuid.get(params)?.path || '';
        if (target === 'selection' && method === 'query') return selected ? [selected.path] : [];
        if (target === 'selection' && method === 'select') {
            select(items.get(Array.isArray(params.path) ? params.path[0] : params.path));
            return;
        }
        if (target === 'selection' && (method === 'clear' || method === 'deselect')) { select(undefined); return; }
        if (target === 'component' && (method === 'query-functions' || method === 'query-all')) return [];
        throw Error('Native renderer does not support ' + target + '.' + method);
    }

    function receive(line) {
        const request = JSON.parse(line);
        try {
            let value;
            switch(request.method) {
                case 'pointer': pointer(request.params); break;
                case 'scene:invoke': value = invoke(request.params.target, request.params.method, request.params.params); break;
                case 'changes': value = [...changes.values()]; break;
                case 'saved':
                    for (const change of request.params) {
                        const latest = changes.get(change.index);
                        if (latest && ['x','y','z'].every(k => latest.value[k] === change.value[k])) changes.delete(change.index);
                    }
                    event('dirty:changed', changes.size > 0); break;
                default: throw Error('Unknown native scene command ' + request.method);
            }
            if (request.id) send({ id: request.id, value });
        } catch (error) { if (request.id) send({ id: request.id, error: String(error) }); }
    }

    function setupOverlay() {
        if (!cc.Graphics || !cc.UITransform) return;
        const layer = cc.Layers.Enum.PROFILER;
        const overlay = new cc.Node('Native editor transform');
        overlay.layer = layer;
        scene.addChild(overlay);
        const transform = overlay.addComponent(cc.UITransform);
        transform.setAnchorPoint(0, 0);
        if (cc.RenderRoot2D) overlay.addComponent(cc.RenderRoot2D);
        const graphics = overlay.addComponent(cc.Graphics);
        const cameraNode = new cc.Node('Native editor handles camera');
        scene.addChild(cameraNode);
        const camera = cameraNode.addComponent(cc.Camera);
        camera.projection = cc.Camera.ProjectionType.ORTHO;
        camera.visibility = layer;
        camera.priority = 0x7fffffff;
        camera.clearFlags = cc.Camera.ClearFlag.DEPTH_ONLY;
        cameraNode.setPosition(0, 0, 100);
        const drawHandles = () => {
            graphics.clear();
            const view = selected && cameraFor(selected.node);
            if (!view) return;
            const size = cc.screen.windowSize;
            camera.orthoHeight = size.height/2;
            cameraNode.setPosition(size.width/2,size.height/2,100);
            graphics.lineWidth = 3;
            for (const { center, dx, dy, color } of handles(view, selected.node.worldPosition)) {
                graphics.strokeColor = color;
                graphics.moveTo(center.x, center.y);
                graphics.lineTo(center.x + dx * 54, center.y + dy * 54);
                graphics.stroke();
            }
        };
        cc.director.on(cc.Director.EVENT_BEFORE_DRAW, drawHandles);
    }

    class Application {
        init(engine) { cc = engine; }
        async start() {
            try {
                const base = window.location.href.replace(/\/$/, '');
                await cc.game.init({ settingsPath: 'src/settings.json', debugMode: cc.DebugMode.WARN,
                    overrideSettings: { assets: { importBase: base+'/sim-assets', nativeBase: base+'/sim-assets' },
                        profiling: { showFPS: false }, splashScreen: { totalTime: 0 } } });
                cc.game.run(() => {
                    const records = JSON.parse(jsb.fileUtils.getStringFromFile('preview-scene.json'));
                    cc.assetManager.loadWithJson(records, (err, asset) => {
                        try {
                            if (err) throw err;
                            scene = asset.scene;
                            if (!scene) throw Error('The selected asset is not a Cocos scene');
                            indexNode(scene, records, records[0].scene.__id__, '/');
                            for (const { node } of byNode.values()) {
                                for (const comp of node.components) {
                                    // The simulator's native modules use PREVIEW constants. Suppress gameplay
                                    // lifecycle methods before the deserialized scene is activated for editing.
                                    if (!cc.js.getClassName(comp).startsWith('cc.') && !comp.constructor._executeInEditMode) {
                                        comp.enabled = false;
                                        for (const name of ['__preload', 'onLoad', 'onEnable', 'start', 'update', 'lateUpdate', 'onDisable', 'onDestroy']) {
                                            if (typeof comp[name] === 'function') comp[name] = undefined;
                                        }
                                    }
                                }
                            }
                            if (!scene.getComponentsInChildren(cc.Camera).some(c => c.enabled)) {
                                const n = new cc.Node('Native editor camera');
                                scene.addChild(n); n.setPosition(8,8,12); n.lookAt(cc.Vec3.ZERO);
                                n.addComponent(cc.Camera);
                            }
                            cc.director.runSceneImmediate(asset);
                            cc.director.pause();
                            cameras = scene.getComponentsInChildren(cc.Camera).sort((a, b) => b.priority - a.priority);
                            setupOverlay();
                            globalThis.__pinkSceneReceive = receive;
                            send({ ready: true });
                        } catch (e) {send({ fatal: String(e) });}
                    });
                });
            } catch (e) {send({ fatal: String(e) });}
        }
    }
    return { setters: [], execute() { exports('Application', Application); } };
});
