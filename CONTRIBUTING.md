# 参与 VMaker

更新于 2026-12-29 23:24（UTC+8）。[变更记录](doc/changelog.md) · [开发者指南](doc/developer-guide.md) · [协作约定](AGENTS.md)

## 报告一次故障

请提供操作系统、浏览器、运行方式和当前版本。用内置示例写明从哪个入口开始、点了什么、期望看到什么、实际看到了什么。画面问题请附视口尺寸和脱敏截图。涉及授权、密钥或用户数据时，按[安全说明](SECURITY.md)处理。

## 提交一项改动

1. 从 [main](https://github.com/fengzhi09/vmaker-studio) 准备分支。先用最小操作复现问题，为要改变的行为加一个测试。
2. 涉及持久化或 RPC 时，先改 [shared](packages/shared/src)，覆盖旧数据和错误输入。浏览器只使用同源 RPC。打开面板、切换视图与查看候选都不应引发模型计费。
3. 在根目录隔离验证。测试期间不要挂载日常工作台的数据目录。

```sh
mkdir -p tmp
export TMPDIR="$PWD/tmp"
export VMAKER_V5_HOME="$(mktemp -d "$TMPDIR/verify.XXXXXX")"
pnpm verify:changed
pnpm verify:release
```

涉及 Three.js 或重建时，按[开发者指南](doc/developer-guide.md)追加对应引擎测试。每次运行一套。UI 或渲染改动需在 Chrome 检查 1440×850、1280×720、390×844 三档，核对保存按钮、横向溢出、控制台与异常响应。使用固定机位复核 3D 变化。

提交说明请写清影响的用户操作、验证命令与结果、还未覆盖的情况。只提交可以公开的文件。贡献的原创内容需允许按 [MITNC-1.0](LICENSE) 分发。引入外部素材请说明来源、许可和改动，保留原作者声明。
