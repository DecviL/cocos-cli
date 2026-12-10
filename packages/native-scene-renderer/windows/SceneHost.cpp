#include "SharedFrame.h"
#include "cocos/application/CocosApplication.h"
#include "cocos/application/ApplicationManager.h"
#include "cocos/core/Root.h"
#include "cocos/platform/BasePlatform.h"
#include "cocos/platform/interfaces/modules/ISystemWindowManager.h"
#include "cocos/platform/FileUtils.h"
#include "cocos/renderer/gfx-agent/DeviceAgent.h"
#include "cocos/renderer/gfx-gles3/GLES3Device.h"
#include "cocos/renderer/gfx-gles3/GLES3GPUObjects.h"
#include "cocos/renderer/pipeline/GlobalDescriptorSetManager.h"
#include "cocos/bindings/jswrapper/SeApi.h"
#include "cocos/engine/EngineEvents.h"
#include "SDL2/SDL_video.h"
#include <windows.h>
#include <bcrypt.h>
#include <algorithm>
#include <charconv>
#include <cstdio>
#include <filesystem>
#include <iterator>
#include <stdexcept>
#include <string>
#include <vector>

namespace {
void configureSceneAntialiasing() {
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

bool editorMessage(se::State &state) {
    const auto &args = state.args();
    if (args.size() != 1 || !args[0].isString()) return false;
    // Keep script messages separate from privileged frame/handle descriptors.
    const auto &json = args[0].toString();
    if (json.size() > 16 * 1024 * 1024 || json.find_first_of("\r\n") != std::string::npos) return false;
    pink::sendMessage("editor " + json);
    return true;
}
SE_BIND_FUNC(editorMessage)

bool fillRandom(se::State &state) {
    const auto &args = state.args();
    if (args.size() != 1 || !args[0].isObject() || !args[0].toObject()->isTypedArray()) return false;
    uint8_t *bytes{};
    size_t length{};
    if (!args[0].toObject()->getTypedArrayData(&bytes, &length) || length > 65536) return false;
    return length == 0 || BCryptGenRandom(nullptr, bytes, static_cast<ULONG>(length), BCRYPT_USE_SYSTEM_PREFERRED_RNG) == 0;
}
SE_BIND_FUNC(fillRandom)

class SceneHost final : public cc::CocosApplication {
public:
    int init() override {
        cc::pipeline::GlobalDSManager::setDescriptorSetLayout();
        cc::ISystemWindowInfo window;
        window.title = "PinK Scene Host";
        const bool prewarming = _wgetenv(L"PINK_SCENE_WAIT_FOR_RESOURCES") != nullptr;
        window.width = prewarming ? 1 : 640;
        window.height = prewarming ? 1 : 480;
        window.flags = cc::ISystemWindow::CC_WINDOW_HIDDEN | cc::ISystemWindow::CC_WINDOW_RESIZABLE;
        CC_GET_PLATFORM_INTERFACE(cc::ISystemWindowManager)->createWindow(window);
        if (cc::CocosApplication::init() != 0) return 1;
        // Root creates the editor swapchain when main.js starts.
        configureSceneAntialiasing();
        const auto resources = std::filesystem::current_path().generic_u8string() + "/";
        cc::FileUtils::getInstance()->setDefaultResourceRootPath(resources);
        cc::FileUtils::getInstance()->setWritablePath(resources);
        {   // Engine initialization has left its own JS handle scope.
            se::AutoHandleScope scope;
            auto *global = se::ScriptEngine::getInstance()->getGlobalObject();
            global->defineFunction("__pinkSceneSend", _SE(editorMessage));
            global->defineFunction("__pinkSceneFillRandom", _SE(fillRandom));
        }
        beforeTick.bind([this]() { tick(); });
        if (!prewarming) startScripts();
        return 0;
    }
private:
    void startScripts() {
        if (scriptsStarted) return;
        scriptsStarted = true;
        runScript("jsb-adapter/web-adapter.js");
        runScript("pink-editor-preload.js");
        runScript("main.js");
    }
    cc::events::BeforeTick::Listener beforeTick;
    cc::Root *attached = nullptr;
    bool scriptsStarted = false;
    bool visible = true;
    int32_t editingFps = 0;
    ULONGLONG reclaimAfter = 0;
    std::string pending;

    void background() {
        if (editingFps) return;
        auto *platform = cc::BasePlatform::getPlatform();
        editingFps = platform->getFps();
        platform->setFps(15);
        pink::retireFrames();
        // Give short tab switches a chance to finish before collecting the idle JS heap.
        reclaimAfter = GetTickCount64() + 500;
    }

    void tick() {
        auto *root = cc::Root::getInstance();
        if (root && attached != root) {
            if (auto *agent = cc::gfx::DeviceAgent::getInstance()) agent->setMultithreaded(false);
            attached = root;
            root->on<cc::Root::AfterRender>([this](cc::Root *) {
                if (visible) pink::publishFrame();
            });
        }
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
        for (size_t end; (end = pending.find('\n')) != std::string::npos;) {
            std::string line = pending.substr(0, end);
            pending.erase(0, end + 1);
            if (line.rfind("release ", 0) == 0) {
                uint64_t sequence{};
                if (std::from_chars(line.data() + 8, line.data() + line.size(), sequence).ec == std::errc{})
                    pink::releaseFrame(sequence);
            } else if (line.rfind("size ", 0) == 0) {
                int w{}, h{};
                if (sscanf_s(line.c_str() + 5, "%d %d", &w, &h) == 2 && w > 0 && h > 0 && w <= 8192 && h <= 8192) {
                    auto *systemWindow = CC_GET_MAIN_SYSTEM_WINDOW();
                    auto *sdl = SDL_GetWindowFromID(systemWindow->getWindowId());
                    if (!sdl) throw std::runtime_error("Native scene window is unavailable");
                    SDL_SetWindowSize(sdl, w, h);
                    systemWindow->setViewSize(w, h);
                    if (auto *root = cc::Root::getInstance()) root->resize(w, h, systemWindow->getWindowId());
                    cc::events::Resize::broadcast(w, h, systemWindow->getWindowId());
                }
            } else if (line == "boot") {
                startScripts();
            } else if (line == "park" || line == "hide") {
                visible = false;
                // The initial hide precedes boot. Keep startup at full speed until park.
                if (scriptsStarted) background();
            } else if (line == "show") {
                if (editingFps) {
                    cc::BasePlatform::getPlatform()->setFps(editingFps);
                    editingFps = 0;
                    if (!reclaimAfter) v8::Isolate::GetCurrent()->IsolateInForegroundNotification();
                    reclaimAfter = 0;
                }
                visible = true;
            }
            else if (!line.empty() && line[0] == '{') {
                se::AutoHandleScope scope;
                se::Value handler;
                auto *global = se::ScriptEngine::getInstance()->getGlobalObject();
                if (global->getProperty("__pinkSceneReceive", &handler) && handler.isObject() && handler.toObject()->isFunction())
                    handler.toObject()->call({se::Value(line)}, global);
            }
        }
        if (reclaimAfter && GetTickCount64() >= reclaimAfter) {
            reclaimAfter = 0;
            auto *isolate = v8::Isolate::GetCurrent();
            isolate->IsolateInBackgroundNotification();
            isolate->LowMemoryNotification();
            pink::trimGraphicsMemory();
            HEAP_OPTIMIZE_RESOURCES_INFORMATION heap{HEAP_OPTIMIZE_RESOURCES_CURRENT_VERSION, 0};
            HeapSetInformation(nullptr, HeapOptimizeResources, &heap, sizeof(heap));
        }
        if (pending.size() > 1024 * 1024) throw std::runtime_error("Scene input message exceeds limit");
    }
};
} // namespace

CC_REGISTER_APPLICATION(SceneHost);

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
