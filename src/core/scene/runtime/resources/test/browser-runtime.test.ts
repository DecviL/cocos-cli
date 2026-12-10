import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { runInNewContext } from 'node:vm';
import { GlobalPaths } from '../../../../../global';
import { browserRuntimeRoutes } from '../browser-runtime';

describe('CLI browser runtime resources', () => {
    const original = GlobalPaths.workspace;
    let directory: string;
    const buildId = '0123456789abcdef';
    beforeEach(() => {
        directory = mkdtempSync(join(tmpdir(), 'cli-browser-resources-'));
        GlobalPaths.workspace = directory;
        mkdirSync(join(directory, 'dist/scene-runtime'), { recursive: true });
    });
    afterEach(() => {
        GlobalPaths.workspace = original;
        rmSync(directory, { recursive: true, force: true });
    });
    function manifest() {
        writeFileSync(join(directory, 'dist/scene-runtime/manifest.json'), JSON.stringify({ apiVersion: 1, buildId }));
    }
    async function request(path: string) {
        const res: any = { setHeader: jest.fn(), json: jest.fn(), sendFile: jest.fn(), sendStatus: jest.fn() };
        res.status = jest.fn(() => res);
        const next = jest.fn();
        await browserRuntimeRoutes[0].handler({ path } as any, res, next);
        expect(next).not.toHaveBeenCalled();
        return res;
    }
    it('reports an unbuilt CLI instead of falling through to project asset routes', async () => {
        const res = await request('/scripting/scene-runtime/manifest.json');
        expect(res.status).toHaveBeenCalledWith(503);
    });
    it('provides project script shims in the browser and preserves the JSB loader', async () => {
        const { buildEditorPreload } = require('../../../../../../workflow/build-scene-runtime');
        const out = join(directory, 'dist/scene-runtime');
        await buildEditorPreload(out);
        const script = readFileSync(join(out, 'editor-stub-preload.js'), 'utf8');
        const environment = { serverURL: 'http://localhost:9527', projectPath: 'D:/project' };
        const camera = {};
        const window: any = { WebEnv: environment };
        runInNewContext(script, { window });
        const path = window.require('path');
        expect(window.require('node:path')).toBe(path);
        expect(path.join(window.Editor.Project.path, 'assets')).toBe('D:/project/assets');
        expect(path.join('D:\\project', 'assets')).toBe('D:/project/assets');
        expect(path.relative('d:/project', 'D:\\project\\assets\\scene.scene')).toBe('assets/scene.scene');
        expect(path.relative('D:/project', 'E:/assets')).toBe('E:/assets');
        expect(path.resolve('..', 'assets')).toBe('D:/assets');
        expect(path.normalize('D:/..')).toBe('D:/');
        expect(path.dirname('D:\\project\\scene.scene')).toBe('D:/project');
        expect(path.basename('D:\\project\\scene.scene', '.scene')).toBe('scene');
        expect(path.extname('D:\\project\\scene.scene')).toBe('.scene');
        expect(path.join('//server/share/project', 'assets')).toBe('//server/share/project/assets');
        expect(path.isAbsolute('D:\\project')).toBe(true);
        expect(() => window.require('missing-package')).toThrow('Module missing-package not found');
        window.cli = { Scene: { Camera: camera } };
        expect(window.cce.Camera).toBe(camera);

        const nativeRequire = jest.fn();
        const nativeWindow = { WebEnv: environment, require: nativeRequire };
        runInNewContext(script, { window: nativeWindow });
        expect(nativeWindow.require).toBe(nativeRequire);
    });
    it('serves a fresh descriptor and immutable files from the selected build', async () => {
        manifest();
        const descriptor = await request('/scripting/scene-runtime/manifest.json');
        expect(descriptor.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
        expect(descriptor.json).toHaveBeenCalledWith({ apiVersion: 1, buildId });
        writeFileSync(join(directory, 'dist/scene-runtime/loader.js'), 'export {};');
        const resource = await request(`/scripting/scene-runtime/${buildId}/loader.js`);
        expect(resource.sendFile).toHaveBeenCalledWith(join(directory, 'dist/scene-runtime/loader.js'), { dotfiles: 'allow' });
        expect(resource.setHeader).toHaveBeenCalledWith('Cache-Control', 'public, max-age=31536000, immutable');
    });
    it('rejects stale builds, missing files and paths outside the artifact directory', async () => {
        manifest();
        expect((await request('/scripting/scene-runtime/old/loader.js')).sendStatus).toHaveBeenCalledWith(404);
        expect((await request(`/scripting/scene-runtime/${buildId}/missing.js`)).sendStatus).toHaveBeenCalledWith(404);
        expect((await request(`/scripting/scene-runtime/${buildId}/%2e%2e%2fsecret.json`)).sendStatus).toHaveBeenCalledWith(403);
        expect((await request(`/scripting/scene-runtime/${buildId}/%2e%2e%5csecret.json`)).sendStatus).toHaveBeenCalledWith(403);
    });
});
