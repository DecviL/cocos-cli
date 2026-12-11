# 模拟器编译与产物

CLI 只负责模拟器原生程序、引擎运行时的编译和产物查询，不提供模拟器预览服务器或进程会话。普通项目构建后的 run 不受影响。

```bash
npm run build:simulator:native
npm run build:simulator:runtime
npm run build:simulator
```

macOS（Apple Silicon 和 Intel）及 Windows x64 的原生构建还会在 Release 目录生成场景宿主和 `pink-scene-application.js`。macOS 的 `PinKSceneHost` 使用 Metal 离屏绘制，通过 Mach 端口共享 IOSurface。Windows 的 `PinKSceneHost.exe` 通过 PinK 随附的 ANGLE 绘制，以 DXGI NT handle 共享场景帧。已有模拟器及运行时产物时，可用 `npm run build:scene-renderer` 单独重建当前平台的编辑宿主。

宿主源码位于 `packages/native-scene-renderer`。CLI 负责 JSB 启动、资源加载和帧传输。相机、Gizmo、节点编辑及事件转发由 `pink-scene-editor-extension` 的 `scene-bundle.js` 提供。启用原生场景编辑时，PinK 需加载支持 `nativeScene` 的扩展版本。

程序化调用使用 `import { Simulator } from 'cocos-cli/host/lib/index'`：保留 `build`、`buildNative`、`buildRuntime`、`isBuilt`、`getManifest`、`getExecutablePath`、`onLog`、`onDidChangeBuildState`。构建按引擎目录排队，同一步骤的并发请求合并，失败后可重试。`isBuilt` 只检查原生可执行程序；需要完整产物时调用 `build`。

原生程序位于 `<engine>/native/simulator/Release`；运行时位于 `<engine>/bin/simulator`。两者构建成功后写入 `simulator-artifact.json`，记录格式版本、类型、平台、架构、引擎版本与构建时间。查询会拒绝不匹配的元数据；旧产物没有元数据时允许读取，建议重新构建。manifest 返回上述目录和可执行入口，消费者不应写入共享编译目录。

`npm run build` 不自动构建模拟器；release 保留模拟器构建流程。原生编译需要对应平台工具链。

`prepareResources/start/stop/restart/launchPreview`、会话查询和运行事件，以及原 CLI `simulator` 预览命令，已迁往私有编辑器包。IDE 改用该包的 `Simulator` 导出；预览资源默认位于项目临时目录。CLI 不加载该包。参见 [抽离说明](scene-editor-extraction.md)。
