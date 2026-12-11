// Install the editor environment before the first native cc class is decorated.
window.WebEnv = JSON.parse(jsb.fileUtils.getStringFromFile('pink-native-session.json'));
// Load the SDK's System.register modules from their stable paths, using the same
// evaluation semantics as the SystemJS HTTP handler.
const pinkEditorModuleRoot = window.WebEnv.enginePath.replace(/\\/g, '/') + '/bin/native-scene-editor/';
window.__pinkSceneLoadModule = file => {
    if (/^src\/(?:cocos-js|builtin)\/[\w-][\w.-]*\.js$/.test(file)) {
        const sdkFile = pinkEditorModuleRoot + file;
        const source = jsb.fileUtils.getStringFromFile(sdkFile);
        if (source) {
            window.eval(source + '\n//# sourceURL=' + encodeURI(sdkFile));
            return;
        }
    }
    return require(file);
};
// The scene gizmos use ChildNode.remove() to dismiss their snap hint on mouseup.
const elementPrototype = Object.getPrototypeOf(document.createElement('div'));
if (!elementPrototype.remove) {
    Object.defineProperty(elementPrototype, 'remove', {
        configurable: true, writable: true, value() { this.parentNode?.removeChild(this); },
    });
}
// JSB implements URL through an HTML anchor. core-js supplies the URL parser
// used by the scene loader, including pack:/// project-script module names.
delete globalThis.URL;
delete globalThis.URLSearchParams;
globalThis.crypto ??= {
    getRandomValues(array) {
        globalThis.__pinkSceneFillRandom(array);
        return array;
    },
    randomUUID() {
        const bytes = this.getRandomValues(new Uint8Array(16));
        bytes[6] = (bytes[6] & 15) | 64;
        bytes[8] = (bytes[8] & 63) | 128;
        const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
        return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
    },
};
