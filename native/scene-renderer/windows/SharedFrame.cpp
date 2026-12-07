#include "SharedFrame.h"
#include "cocos/renderer/gfx-base/GFXDevice.h"
#include "cocos/renderer/gfx-gles-common/eglw.h"
#include "cocos/renderer/gfx-gles-common/gles2w.h"
#include <d3d11.h>
#include <dxgi1_2.h>
#include <wrl/client.h>
#include <io.h>
#include <array>
#include <stdexcept>

using Microsoft::WRL::ComPtr;
namespace pink {
namespace {
struct FrameSlot {
    ComPtr<ID3D11Texture2D> target;
    ComPtr<IDXGIKeyedMutex> mutex;
    HANDLE shared = nullptr;
    D3D11_TEXTURE2D_DESC desc{};
    uint64_t sequence = 0;
    ~FrameSlot() { if (shared) CloseHandle(shared); }
};
std::array<FrameSlot, 2> slots;
uint64_t nextSequence = 1;
ComPtr<ID3D11Query> completion;
bool adapterReported = false;

void check(HRESULT result, const char *operation) {
    if (FAILED(result)) throw std::runtime_error(std::string(operation) + " HRESULT=" + std::to_string(result));
}

void allocate(FrameSlot &slot, ID3D11Device *device, const D3D11_TEXTURE2D_DESC &source, DXGI_FORMAT format) {
    if (slot.shared) { CloseHandle(slot.shared); slot.shared = nullptr; }
    slot.target.Reset();
    slot.mutex.Reset();
    slot.desc = {};
    slot.desc.Width = source.Width;
    slot.desc.Height = source.Height;
    slot.desc.MipLevels = slot.desc.ArraySize = slot.desc.SampleDesc.Count = 1;
    slot.desc.Format = format;
    slot.desc.Usage = D3D11_USAGE_DEFAULT;
    slot.desc.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
    slot.desc.MiscFlags = D3D11_RESOURCE_MISC_SHARED_NTHANDLE | D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX;
    check(device->CreateTexture2D(&slot.desc, nullptr, &slot.target), "CreateTexture2D");
    ComPtr<IDXGIResource1> resource;
    check(slot.target.As(&resource), "IDXGIResource1");
    check(slot.target.As(&slot.mutex), "IDXGIKeyedMutex");
    check(resource->CreateSharedHandle(nullptr, DXGI_SHARED_RESOURCE_READ | DXGI_SHARED_RESOURCE_WRITE, nullptr, &slot.shared), "CreateSharedHandle");
}
} // namespace

// Descriptor pipe is inherited only by our child process. Project script output is on stdout/stderr.
void sendMessage(const std::string &message) {
    const std::string line = message + "\n";
    int written = _write(3, line.data(), static_cast<unsigned>(line.size()));
    if (written < 0 || static_cast<size_t>(written) != line.size()) throw std::runtime_error("Scene renderer disconnected");
}

void publishFrame() {
    FrameSlot *slot = nullptr;
    for (auto &item : slots) if (!item.sequence) { slot = &item; break; }
    if (!slot) return;
    EGLAttrib eglDevice{}, devicePointer{};
    auto display = eglGetCurrentDisplay();
    if (!eglQueryDisplayAttribEXT || !eglQueryDeviceAttribEXT ||
        !eglQueryDisplayAttribEXT(display, EGL_DEVICE_EXT, &eglDevice) ||
        !eglQueryDeviceAttribEXT(reinterpret_cast<EGLDeviceEXT>(eglDevice), EGL_D3D11_DEVICE_ANGLE, &devicePointer) ||
        !devicePointer) throw std::runtime_error("The native scene requires ANGLE with a D3D11 device");
    auto *device = reinterpret_cast<ID3D11Device *>(devicePointer);
    if (!adapterReported) {
        ComPtr<IDXGIDevice> dxgi;
        ComPtr<IDXGIAdapter> adapter;
        DXGI_ADAPTER_DESC info{};
        check(device->QueryInterface(IID_PPV_ARGS(&dxgi)), "Query graphics adapter");
        check(dxgi->GetAdapter(&adapter), "Get graphics adapter");
        check(adapter->GetDesc(&info), "Describe graphics adapter");
        sendMessage("{\"type\":\"adapter\",\"vendor\":" + std::to_string(info.VendorId) +
            ",\"device\":" + std::to_string(info.DeviceId) + "}");
        adapterReported = true;
    }
    ComPtr<ID3D11DeviceContext> context;
    device->GetImmediateContext(&context);
    // The engine's AfterRender event runs after the final color pass, before swap/present.
    glFlush();
    ComPtr<ID3D11RenderTargetView> view;
    context->OMGetRenderTargets(1, &view, nullptr);
    if (!view) return;
    ComPtr<ID3D11Resource> resource;
    ComPtr<ID3D11Texture2D> source;
    view->GetResource(&resource);
    check(resource.As(&source), "Read Cocos render target");
    D3D11_TEXTURE2D_DESC desc{};
    source->GetDesc(&desc);
    D3D11_RENDER_TARGET_VIEW_DESC targetView{};
    view->GetDesc(&targetView);
    DXGI_FORMAT format{};
    const char *pixelFormat;
    switch (targetView.Format) {
        case DXGI_FORMAT_R8G8B8A8_UNORM: case DXGI_FORMAT_R8G8B8A8_UNORM_SRGB: format = DXGI_FORMAT_R8G8B8A8_UNORM; pixelFormat = "rgba"; break;
        case DXGI_FORMAT_B8G8R8A8_UNORM: case DXGI_FORMAT_B8G8R8A8_UNORM_SRGB: format = DXGI_FORMAT_B8G8R8A8_UNORM; pixelFormat = "bgra"; break;
        default: throw std::runtime_error("Unsupported native scene color target format " + std::to_string(targetView.Format));
    }
    if (!slot->target || slot->desc.Width != desc.Width || slot->desc.Height != desc.Height || slot->desc.Format != format)
        allocate(*slot, device, desc, format);
    if (!completion) {
        const D3D11_QUERY_DESC query{D3D11_QUERY_EVENT, 0};
        check(device->CreateQuery(&query, &completion), "Create frame completion query");
    }
    HRESULT lock = slot->mutex->AcquireSync(0, 0);
    if (lock == WAIT_TIMEOUT) return;
    if (lock != S_OK) throw std::runtime_error("Shared scene texture mutex unavailable");
    if (desc.SampleDesc.Count > 1) context->ResolveSubresource(slot->target.Get(), 0, source.Get(), 0, format);
    else context->CopySubresourceRegion(slot->target.Get(), 0, 0, 0, 0, source.Get(), 0, nullptr);
    check(slot->mutex->ReleaseSync(0), "Release frame mutex");
    context->End(completion.Get());
    context->Flush();
    HRESULT result;
    const auto start = GetTickCount64();
    while ((result = context->GetData(completion.Get(), nullptr, 0, 0)) == S_FALSE) {
        if (GetTickCount64() - start > 3000) throw std::runtime_error("Native scene GPU timed out");
        SwitchToThread();
    }
    check(result, "Complete scene frame");
    slot->sequence = nextSequence++;
    sendMessage("{\"type\":\"frame\",\"seq\":" + std::to_string(slot->sequence) +
        ",\"width\":" + std::to_string(desc.Width) + ",\"height\":" + std::to_string(desc.Height) +
        ",\"pixelFormat\":\"" + pixelFormat + "\",\"handle\":\"" + std::to_string(reinterpret_cast<uintptr_t>(slot->shared)) + "\"}");
}

void releaseFrame(uint64_t sequence) {
    for (auto &slot : slots) if (slot.sequence == sequence) slot.sequence = 0;
}
} // namespace pink
