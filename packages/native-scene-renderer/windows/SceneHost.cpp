#include "../SceneHost.h"
#include "cocos/application/ApplicationManager.h"
#include "cocos/platform/BasePlatform.h"
#include "cocos/platform/interfaces/modules/ISystemWindow.h"
#include "cocos/platform/interfaces/modules/ISystemWindowManager.h"
#include "cocos/renderer/gfx-gles3/GLES3Device.h"
#include "cocos/renderer/gfx-gles3/GLES3GPUObjects.h"
#include "SDL2/SDL_video.h"
#include <windows.h>
#include <bcrypt.h>
#include <algorithm>
#include <cstdio>
#include <filesystem>
#include <iterator>
#include <stdexcept>
#include <string>
#include <vector>

namespace pink {
void configureSceneRenderer() {
    auto *device = cc::gfx::GLES3Device::getInstance();
    if (!device) return;
    auto *context = device->context();
    const auto display = context->eglDisplay;
    const auto original = context->eglConfig;
    EGLint best{};
    if (!eglGetConfigAttrib(display, original, EGL_SAMPLES, &best) || best >= 4) return;
    const EGLint attributes[] = {EGL_SURFACE_TYPE, EGL_WINDOW_BIT | EGL_PBUFFER_BIT,
                                 EGL_RENDERABLE_TYPE, EGL_OPENGL_ES3_BIT_KHR,
                                 EGL_SAMPLE_BUFFERS, 1, EGL_SAMPLES, 2, EGL_NONE};
    EGLint count{};
    if (!eglChooseConfig(display, attributes, nullptr, 0, &count) || count == 0) return;
    std::vector<EGLConfig> configs(count);
    if (!eglChooseConfig(display, attributes, configs.data(), count, &count)) return;
    // The window and the context must agree on their color and depth/stencil formats.
    const EGLint format[] = {EGL_COLOR_BUFFER_TYPE, EGL_RED_SIZE, EGL_GREEN_SIZE, EGL_BLUE_SIZE,
                             EGL_ALPHA_SIZE, EGL_LUMINANCE_SIZE, EGL_DEPTH_SIZE, EGL_STENCIL_SIZE};
    for (EGLConfig config : configs) {
        EGLint samples{};
        if (!eglGetConfigAttrib(display, config, EGL_SAMPLES, &samples) || samples <= best || samples > 4) continue;
        if (std::all_of(std::begin(format), std::end(format), [&](EGLint key) {
                EGLint existing{}, candidate{};
                return eglGetConfigAttrib(display, original, key, &existing) &&
                       eglGetConfigAttrib(display, config, key, &candidate) && existing == candidate;
            })) {
            context->eglConfig = config;
            best = samples;
            if (samples == 4) break;
        }
    }
}

bool fillRandomBytes(uint8_t *bytes, size_t length) {
    return BCryptGenRandom(nullptr, bytes, static_cast<ULONG>(length), BCRYPT_USE_SYSTEM_PREFERRED_RNG) == 0;
}

void createSceneWindow(int width, int height) {
    cc::ISystemWindowInfo window;
    window.title = "PinK Scene Host";
    window.width = width;
    window.height = height;
    window.flags = cc::ISystemWindow::CC_WINDOW_HIDDEN | cc::ISystemWindow::CC_WINDOW_RESIZABLE;
    CC_GET_PLATFORM_INTERFACE(cc::ISystemWindowManager)->createWindow(window);
}

void resizeSceneWindow(int width, int height) {
    auto *window = SDL_GetWindowFromID(CC_GET_MAIN_SYSTEM_WINDOW()->getWindowId());
    if (!window) throw std::runtime_error("Native scene window is unavailable");
    SDL_SetWindowSize(window, width, height);
}

void readCommands(std::string &pending) {
    auto input = GetStdHandle(STD_INPUT_HANDLE);
    DWORD remaining{};
    if (!PeekNamedPipe(input, nullptr, 0, nullptr, &remaining, nullptr)) {
        ExitProcess(0); // The owning editor has exited.
    }
    if (remaining) {
        char block[8192];
        DWORD bytes{};
        if (ReadFile(input, block, (std::min)(remaining, static_cast<DWORD>(sizeof(block))), &bytes, nullptr))
            pending.append(block, bytes);
    }
}
} // namespace pink

int WINAPI WinMain(HINSTANCE, HINSTANCE, LPSTR, int) {
    setvbuf(stderr, nullptr, _IONBF, 0);
    try {
        SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        const auto *angle = _wgetenv(L"PINK_SCENE_ANGLE_DIR");
        if (!angle || !std::filesystem::path(angle).is_absolute()) throw std::runtime_error("Missing Electron ANGLE directory");
        for (const wchar_t *library : {L"libGLESv2.dll", L"libEGL.dll"}) {
            const auto path = std::filesystem::path(angle) / library;
            if (!LoadLibraryExW(path.c_str(), nullptr, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32))
                throw std::runtime_error("Could not load Electron ANGLE");
        }
        START_PLATFORM(0, nullptr);
    } catch (const std::exception &error) {
        fprintf(stderr, "PinK scene host: %s\n", error.what());
        return 1;
    }
}
