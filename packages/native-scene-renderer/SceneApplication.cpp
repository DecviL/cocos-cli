#include "SceneHost.h"
#include "cocos/application/CocosApplication.h"
#include "cocos/application/ApplicationManager.h"
#include "cocos/core/Root.h"
#include "cocos/platform/BasePlatform.h"
#include "cocos/platform/interfaces/modules/ISystemWindow.h"
#include "cocos/platform/interfaces/modules/ISystemWindowManager.h"
#include "cocos/platform/FileUtils.h"
#include "cocos/renderer/gfx-agent/DeviceAgent.h"
#include "cocos/renderer/gfx-base/GFXFramebuffer.h"
#include "cocos/renderer/pipeline/GlobalDescriptorSetManager.h"
#include "cocos/scene/Camera.h"
#include "cocos/bindings/jswrapper/SeApi.h"
#include "cocos/engine/EngineEvents.h"
#include <charconv>
#include <chrono>
#include <cstdlib>
#include <filesystem>
#include <optional>
#include <sstream>
#include <stdexcept>
#include <unordered_map>

namespace {
// Only IDs admitted by the workbench may export textures. Store window IDs,
// not pointers, because resizing or closing a view can release its target.
std::unordered_map<std::string, std::optional<uint32_t>> targets;
bool multiSceneFrames = false;

bool setSceneTarget(se::State &state) {
    const auto &args = state.args();
    auto *root = cc::Root::getInstance();
    if (!root || args.size() != 2 || !args[0].isString()) return false;
    const auto entry = targets.find(args[0].toString());
    if (entry == targets.end()) return true; // Retired during asynchronous open.
    multiSceneFrames = true;
    if (args[1].isNull()) {
        entry->second.reset();
        return true;
    }
    if (!args[1].isObject()) return false;
    const auto *requested = args[1].toObject()->getPrivateData();
    for (const auto &window : root->getWindows()) {
        if (window.get() == requested && !window->getSwapchain()) {
            entry->second = window->getRenderWindowId();
            return true;
        }
    }
    return false;
}
SE_BIND_FUNC(setSceneTarget)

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
    return length == 0 || pink::fillRandomBytes(bytes, length);
}
SE_BIND_FUNC(fillRandom)

class SceneApplication final : public cc::CocosApplication {
public:
    int init() override {
        cc::pipeline::GlobalDSManager::setDescriptorSetLayout();
        const bool prewarming = std::getenv("PINK_SCENE_WAIT_FOR_RESOURCES") != nullptr;
        pink::createSceneWindow(prewarming ? 1 : 640, prewarming ? 1 : 480);
        if (cc::CocosApplication::init() != 0) return 1;
        // Root creates the editor swapchain when main.js starts.
        pink::configureSceneRenderer();
        const auto resources = std::filesystem::current_path().generic_u8string() + "/";
        cc::FileUtils::getInstance()->setDefaultResourceRootPath(resources);
        cc::FileUtils::getInstance()->setWritablePath(resources);
        {   // Engine initialization has left its own JS handle scope.
            se::AutoHandleScope scope;
            auto *global = se::ScriptEngine::getInstance()->getGlobalObject();
            global->defineFunction("__pinkSceneSend", _SE(editorMessage));
            global->defineFunction("__pinkSceneFillRandom", _SE(fillRandom));
            global->defineFunction("__pinkSetSceneTarget", _SE(setSceneTarget));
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
    std::optional<std::chrono::steady_clock::time_point> reclaimAfter;
    std::string pending;
    std::string frameView;
    uint64_t frameNumber = 0;

    void publishViews(cc::Root *root) {
        if (!visible) return;
        ++frameNumber;
        if (!multiSceneFrames) {
            pink::publishFrame(frameView, 0, nullptr);
            return;
        }
        const auto &cameras = root->getCameraList();
        for (const auto &[view, id] : targets) {
            if (!id) continue;
            for (const auto *camera : cameras) {
                auto *window = camera->getWindow();
                if (!window || window->getRenderWindowId() != *id) continue;
                auto *texture = window->getFramebuffer()->getColorTextures()[0];
                pink::publishFrame(view, frameNumber, texture);
                break; // The editor camera and gizmos compose one final texture.
            }
        }
    }

    void background() {
        if (editingFps) return;
        auto *platform = cc::BasePlatform::getPlatform();
        editingFps = platform->getFps();
        platform->setFps(15);
        pink::retireFrames();
        // Give short tab switches a chance to finish before collecting the idle JS heap.
        reclaimAfter = std::chrono::steady_clock::now() + std::chrono::milliseconds(500);
    }

    void tick() {
        auto *root = cc::Root::getInstance();
        if (root && attached != root) {
            if (auto *agent = cc::gfx::DeviceAgent::getInstance()) agent->setMultithreaded(false);
            attached = root;
            root->on<cc::Root::AfterRender>([this](cc::Root *sender) { publishViews(sender); });
        }
        pink::readCommands(pending);
        for (size_t end; (end = pending.find('\n')) != std::string::npos;) {
            std::string line = pending.substr(0, end);
            pending.erase(0, end + 1);
            if (line.rfind("release ", 0) == 0) {
                uint64_t sequence{};
                if (std::from_chars(line.data() + 8, line.data() + line.size(), sequence).ec == std::errc{})
                    pink::releaseFrame(sequence);
            } else if (line.rfind("view ", 0) == 0 || line.rfind("retire ", 0) == 0) {
                // Only the owning workbench can assign a texture destination.
                const bool select = line[0] == 'v';
                const auto view = line.substr(select ? 5 : 7);
                if (view.size() != 36 || view.find_first_not_of("0123456789abcdefABCDEF-") != std::string::npos) continue;
                if (select) {
                    frameView = view;
                    targets.try_emplace(view);
                } else {
                    targets.erase(view);
                    pink::retireFrames(view);
                }
            } else if (line.rfind("size ", 0) == 0) {
                int w{}, h{};
                if (std::istringstream(line.substr(5)) >> w >> h && w > 0 && h > 0 && w <= 8192 && h <= 8192) {
                    auto *systemWindow = CC_GET_MAIN_SYSTEM_WINDOW();
                    pink::resizeSceneWindow(w, h);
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
                    reclaimAfter.reset();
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
        if (reclaimAfter && std::chrono::steady_clock::now() >= *reclaimAfter) {
            reclaimAfter.reset();
            auto *isolate = v8::Isolate::GetCurrent();
            isolate->IsolateInBackgroundNotification();
            isolate->LowMemoryNotification();
            pink::trimGraphicsMemory();
        }
        if (pending.size() > 1024 * 1024) throw std::runtime_error("Scene input message exceeds limit");
    }
};
} // namespace

CC_REGISTER_APPLICATION(SceneApplication);
