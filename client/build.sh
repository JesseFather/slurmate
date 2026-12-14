#!/bin/bash
# 打包客户端安装包。文件名里的版本段用两段的发布标识（cluster/slurmate-sessiond
# 的 RELEASE），不是 package.json 的三段版本。electron-builder 的 buildVersion
# 会把它当语义化版本归一化（0.40 变成 0.4），所以这里改成环境变量，由
# artifactName 里的 ${env.SLURMATE_RELEASE} 直接取。
set -euo pipefail
cd "$(dirname "$0")"
rel="$(sed -n 's/^RELEASE = "\(.*\)"$/\1/p' ../cluster/slurmate-sessiond)"
if [ -z "$rel" ]; then
  echo "读取 cluster/slurmate-sessiond 的 RELEASE 失败" >&2
  exit 1
fi
export SLURMATE_RELEASE="$rel"
exec npx electron-builder --publish never "$@"
