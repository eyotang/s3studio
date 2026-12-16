# 发布规则

每个版本的发布描述先写完整英文，再写中文；英文和中文均须覆盖主要变更及安装注意事项，macOS 的 `xattr` 说明和完整命令在两种语言中都要提供。

每次创建或更新版本发布时，必须在 `docs/releases/<版本>.md` 和 GitHub Release 描述中包含 macOS 无法打开应用时的处理说明及以下完整命令；即使本次更新仅涉及其他平台，也要保留该说明：

## macOS 无法打开应用

将 S3 Studio 放入「应用程序」文件夹，核对官方 Release 来源及 SHA-256 后，在终端执行：

```bash
sudo xattr -d com.apple.quarantine "/Applications/S3 Studio.app"
```

发布完成后，读取 GitHub Release 描述，确认该说明和命令已实际显示。复用已有发布说明时也必须检查并补齐；无需用户再次提醒。

## 正式发布必须同步更新清单

推送版本标签前，确认 `eyotang/s3studio` 的 GitHub Actions `release` 环境仅允许 `v*` 标签部署。默认使用自动同步，须确认已配置以下任一环境密钥。同步作业的默认 `GITHUB_TOKEN` 仅有本仓库的读取权限。

- `APP_UPDATE_TOKEN` 使用仅授权 `eyotang/app-update` 的细粒度令牌，授予 Contents 读写权限。
- `APP_UPDATE_DEPLOY_KEY` 使用专用 SSH 私钥，对应公钥在 `eyotang/app-update` 注册为可写部署密钥。

仅当未配置上述密钥且用户同意由发布者同步时，可用本机已有权限完成同一同步。推送标签前确认本机可读取正式附件、推送目标仓库并查看部署。禁止将个人令牌上传到 CI。工作流在没有跨仓密钥时只校验正式附件与公网清单，无法读取私有仓库，仍须由发布者核对目标提交和部署。

[`build.yml`](.github/workflows/build.yml) 的 `release` 作业成功后，必须通过 [`update-feed.yml`](.github/workflows/update-feed.yml) 将本次 `eyotang/s3studio` 正式 Release 的 `latest.json` 附件原样同步到 `eyotang/app-update` 的 `main` 分支，只提交 `s3studio/latest.json`。保留全部平台、签名和其他字段，禁止手工重建清单。

仅同步与当前标签、应用版本一致的最新公开稳定版。核对附件状态、清单和各平台安装包的 SHA-256，以及对应版本的官方下载地址和可访问性。相同内容跳过提交。遇到并发推送须基于最新 `main` 重试，禁止强推或回退版本。

发布完成前，确认 `sync-update-feed` 成功，并检查 [app-update 部署](https://github.com/eyotang/app-update/actions/workflows/deploy.yml)。核对 `main` 上的 `s3studio/latest.json` 及[公网清单](https://app-update.bensetang.workers.dev/s3studio/latest.json) 的 `version` 与标签一致，两个文件均须与本次 Release 附件逐字节相同。

由发布者同步时，在本次正式标签的干净检出目录下等待 `release` 成功，随即执行下列命令。使用新克隆的目标仓库，脚本会切换到最新的 `main` 并提交。两种模式的工作流都要逐字节验证公网清单，约 8 分钟后仍未匹配则失败，核验部署后仅重跑同步。

```bash
set -eu
TAG=$(git describe --tags --exact-match --match 'v*' HEAD)
FEED=$(mktemp -d)
gh repo clone eyotang/app-update "$FEED" -- --depth=1 --branch main
GITHUB_REF_NAME="$TAG" node scripts/sync-update-feed.mjs "$FEED"
GITHUB_REF_NAME="$TAG" node scripts/sync-update-feed.mjs --verify-public
```

- 正式发布尚未成功时，先排查构建或发布错误，禁止从草稿、预发布或本地构建目录补传清单。
- 正式发布成功但同步失败时，修复授权或下载问题后重跑失败的同步作业。也可将 `TAG` 设为包含该工作流的当前最新正式标签（含 `v` 前缀），执行 `gh workflow run update-feed.yml --repo eyotang/s3studio --ref "$TAG"`。只重试同步，无需重建或覆盖 Release。
- 若目标文件已正确提交但公网校验失败，在 `eyotang/app-update` 重跑 `main` 的 `deploy.yml`，再核对公网内容。

## 验证、提交与发布

用户要求修复或改进后，完成相关验证即主动提交并推送改动；涉及应用行为的变更递增补丁版本，更新全部版本号及发布说明并推送版本标签，跟进自动构建和发布直到结果明确。无需用户再次要求提交或发布。文档变更只提交推送，不单独发布应用版本。验证失败时先修复，不能将失败的版本发布；若遇到无法解决的阻塞，说明具体原因。

修改多语言时，遵循 [src-core/locales/README.md](src-core/locales/README.md)，同步语言文件与动态文案宏后再测试发布。
