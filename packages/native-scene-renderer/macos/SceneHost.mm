#include "../SceneHost.h"
#include "cocos/application/ApplicationManager.h"
#include "cocos/platform/BasePlatform.h"
#include "cocos/platform/interfaces/modules/ISystemWindow.h"
#include "cocos/platform/interfaces/modules/ISystemWindowManager.h"
#include "SDL2/SDL_hints.h"
#import <AppKit/AppKit.h>
#import <Metal/Metal.h>
#import <QuartzCore/CAMetalLayer.h>
#include <cerrno>
#include <fcntl.h>
#include <stdexcept>
#include <unistd.h>

namespace pink {
namespace {
NSView *view;
}

void createSceneWindow(int width, int height) {
    // JSB obtains its backing scale from the system window. Keep that window offscreen;
    // the workbench presents its drawable and supplies the viewport size in physical pixels.
    cc::ISystemWindowInfo info;
    info.title = "PinK Scene Host";
    info.x = info.y = -32000;
    info.width = info.height = 1;
    info.flags = cc::ISystemWindow::CC_WINDOW_HIDDEN | cc::ISystemWindow::CC_WINDOW_BORDERLESS;
    auto *window = CC_GET_PLATFORM_INTERFACE(cc::ISystemWindowManager)->createWindow(info);
    view = reinterpret_cast<NSView *>(window->getWindowHandle());
    [view.window orderOut:nil];
    if (![(CAMetalLayer *)view.layer device]) throw std::runtime_error("Native scene rendering requires Metal");
    resizeSceneWindow(width, height);
    window->setViewSize(width, height);
}

void resizeSceneWindow(int width, int height) {
    ((CAMetalLayer *)view.layer).drawableSize = CGSizeMake(width, height);
}

void configureSceneRenderer() {}

bool fillRandomBytes(uint8_t *bytes, size_t length) {
    arc4random_buf(bytes, length);
    return true;
}

void readCommands(std::string &pending) {
    char data[8192];
    ssize_t count = read(STDIN_FILENO, data, sizeof(data));
    if (count > 0) pending.append(data, static_cast<size_t>(count));
    else if (count == 0) _exit(0);
    else if (errno != EAGAIN && errno != EINTR) throw std::runtime_error("Failed to read scene commands");
}
} // namespace pink

int main(int argc, const char **argv) {
    @autoreleasepool {
        try {
            if (fcntl(STDIN_FILENO, F_SETFL, O_NONBLOCK) < 0) throw std::runtime_error("Scene input is unavailable");
            SDL_SetHint(SDL_HINT_MAC_BACKGROUND_APP, "1");
            SDL_SetHint(SDL_HINT_NO_SIGNAL_HANDLERS, "1"); // PinK terminates the host with SIGTERM.
            [NSApplication.sharedApplication setActivationPolicy:NSApplicationActivationPolicyProhibited];
            START_PLATFORM(argc, argv);
        } catch (const std::exception &error) {
            fprintf(stderr, "PinK scene host: %s\n", error.what());
            return 1;
        }
    }
}
