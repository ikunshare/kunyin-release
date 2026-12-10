# kunyin-release

坤音全平台发布仓库，通过 GitHub Actions 从私有源码仓库拉取代码、完成原生协议 `amice` 加固与打包，并统一发布到 Releases。

- **Android 源码**：`ikunshare/kunyin`
- **Desktop 源码**：`ikunshare/kunyin-desktop`

## 1. 发布前必须配置的 Secrets

在 `ikunshare/kunyin-release` 的 **Settings → Secrets and variables → Actions** 中确认以下配置：

| 类型 | 名称 | 用途 | 状态说明 |
| --- | --- | --- | --- |
| Secret | `SOURCE_REPO_TOKEN` | 拉取 `ikunshare/kunyin` 与 `ikunshare/kunyin-desktop` 私有源码（Fine-grained PAT，需开启两仓库 `Contents: Read`） | **需补充** |
| Secret | `KEYSTORE_STORE_FILE_BASE64` | Android Release 签名证书 Base64 | **需补充** |
| Secret | `KEYSTORE_STORE_FILE` | 签名证书文件名（如 `release.jks`，可选，默认 `release-keystore.jks`） | **按需补充** |
| Secret | `KEYSTORE_KEY_ALIAS` | Android 签名 Alias | **需补充** |
| Secret | `KEYSTORE_PASSWORD` | Keystore 密码 | **需补充** |
| Secret | `KEYSTORE_KEY_PASSWORD` | Key 密码 | **需补充** |
| Secret | `KUNYIN_APP_SERVER_PUB` | 私有协议服务端公钥 | 已配置 |
| Secret | `KUNYIN_APP_PROOF_SECRET` | 私有协议签名密钥 | 已配置 |
| Secret | `KUNYIN_APP_CERT_SHA256` | Android 签名证书 SHA-256 指纹 | 已配置 |
| Secret / Variable | `KUNYIN_APP_KEY_VER` | 私有协议密钥版本（默认回退 `1`） | 已配置 |

## 2. 触发方式

### 方式一：GitHub 网页一键触发（推荐）

打开仓库 **Actions** 页面：

- **Quick Release**（`.github/workflows/release.yml`）：支持一次点击同时或单独发布 Android / Desktop，默认直接拉取两仓 `main` 并发布 Release。
- **Android Release**（`.github/workflows/android.yml`）：单独发布 Android，可切换 `release` / `debug` 变体。
- **Desktop Release**（`.github/workflows/desktop.yml`）：单独发布 Desktop，可选构建 `all` / `windows` / `macos` / `linux`。

### 方式二：命令行一键触发（`gh`）

```bash
# 一键双端发版（默认 main）
gh workflow run release.yml -R ikunshare/kunyin-release

# 仅发 Android（指定源码 tag 或分支）
gh workflow run android.yml -R ikunshare/kunyin-release -f ref=main -f variant=release

# 仅发 Desktop Windows + 自定义更新说明
gh workflow run desktop.yml -R ikunshare/kunyin-release -f platforms=windows -f release_notes="修复已知问题"
```

### 方式三：推送平台专属 Tag 自动发版

在 `kunyin-release` 仓库推送以下前缀的 Tag（避免 Android 与 Desktop 版本号冲突）：

- Android：`git tag android-v1.0.6 && git push origin android-v1.0.6`
- Desktop：`git tag desktop-v1.1.2 && git push origin desktop-v1.1.2`

工作流会自动尝试在对应私有仓查找同名 `v*` Tag（如 `v1.0.6` / `v1.1.2`）；若私有仓尚未打该 Tag，会自动回落拉取 `main` 分支最新代码构建。

## 3. Release 规范与详情生成

- **Release 标题**：统一为 `平台 - 版本号`
  - Android：`Android - v1.0.6-β1`（Tag：`android-v1.0.6-β1`）
  - Desktop：`Desktop - v1.1.1`（Tag：`desktop-v1.1.1`）
- **预发布识别**：版本号包含 `-` / `alpha` / `beta` / `rc` / `β`、Android `debug` 变体或手动勾选 `prerelease` 时自动标记为 Pre-release。
- **Release 详情（`.github/scripts/generate-release-notes.mjs`）**：
  1. 若手动填写了 `release_notes`，优先使用自定义说明；
  2. 否则自动从私有源码仓 `LOG.md`（Android）或 `CHANGELOG.md`（Desktop）截取当前版本日志；
  3. 若更新日志尚未编写当前版本，则自动读取私有仓自上个版本 Tag 以来的提交记录，按「新增功能 / 问题修复 / 优化与改进 / 其他更新」自动分类整理；
  4. 自动计算所有安装包的大小、**MD5** 与 **SHA-256** 校验表，并附对应平台安装说明与构建基线信息（不暴露私有仓库链接）。
