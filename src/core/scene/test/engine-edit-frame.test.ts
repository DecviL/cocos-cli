jest.mock('cc', () => ({
    Component: class {}, GeometryRenderer: class {}, Node: class {}, director: {},
}));
jest.mock('../scene-process/service/core/decorator', () => ({
    register: () => () => undefined, Service: {},
}));

import { EngineService } from '../scene-process/service/engine';

describe('edit-mode frame scheduling', () => {
    const requestFrame = jest.fn(() => 0);
    const cancelFrame = jest.fn();
    let service: EngineService;
    const original = {
        cc: Reflect.get(globalThis, 'cc'),
        requestAnimationFrame: globalThis.requestAnimationFrame,
        cancelAnimationFrame: globalThis.cancelAnimationFrame,
    };

    beforeEach(() => {
        jest.useFakeTimers();
        Object.assign(globalThis, {
            cc: { sys: { isNative: true } },
            requestAnimationFrame: requestFrame,
            cancelAnimationFrame: cancelFrame,
        });
        service = new EngineService();
        jest.spyOn(service, 'broadcast').mockImplementation(() => {});
    });

    afterEach(() => {
        service.pause();
        Object.assign(globalThis, original);
        jest.clearAllMocks();
        jest.useRealTimers();
    });

    it('uses a single native frame callback across repeated resumes and cancels it on pause', () => {
        service.resume();
        service.resume();
        expect(requestFrame).toHaveBeenCalledTimes(1);
        expect(jest.getTimerCount()).toBe(0);
        service.pause();
        expect(cancelFrame).toHaveBeenCalledWith(0);
        service.resume();
        expect(requestFrame).toHaveBeenCalledTimes(2);
    });

    it('keeps the web timer and uses animation frames during capture', () => {
        Object.assign(globalThis, { cc: { sys: { isNative: false } } });
        service.resume();
        service.resume();
        expect(requestFrame).not.toHaveBeenCalled();
        expect(jest.getTimerCount()).toBe(1);
        service.pause();
        expect(jest.getTimerCount()).toBe(0);
        service.capture = true;
        service.resume();
        service.resume();
        expect(requestFrame).toHaveBeenCalledTimes(1);
    });
});
