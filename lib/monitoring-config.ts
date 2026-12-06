import { readFileSync } from 'node:fs';
import * as path from 'node:path';

// Agent、アラーム、既存EC2向けスクリプトで同じ設定を使用する。
export const agentConfiguration = JSON.parse(
  readFileSync(path.join(__dirname, '../assets/cloudwatch-agent.json'), 'utf8'),
) as {
  agent: { metrics_collection_interval: number; omit_hostname: boolean; run_as_user: string };
  metrics: {
    namespace: string;
    append_dimensions: { InstanceId: string };
    metrics_collected: {
      mem: { measurement: string[]; metrics_collection_interval: number };
      disk: { measurement: string[]; resources: string[]; drop_device: boolean; metrics_collection_interval: number };
    };
  };
  logs: { logs_collected: { files: { collect_list: {
    file_path: string; log_group_name: string; log_stream_name: string;
  }[] } } };
};

// 標準AL2023のルートFS。実機と異なる場合はこの値を修正して再synthする。
export const ROOT_FILESYSTEM_TYPE = 'xfs';
export const AGENT_CONFIG_PATH = '/opt/aws/amazon-cloudwatch-agent/etc/portfolio.json';

export function renderAgentSetup(): string {
  // 引用付きheredocで ${aws:InstanceId} をシェル展開せず、そのまま保存する。
  return `#!/bin/bash
set -euo pipefail
# アラームが参照するfstypeと実際のルートFSを照合する。
root_fstype=$(findmnt -n -o FSTYPE /)
if [ "$root_fstype" != '${ROOT_FILESYSTEM_TYPE}' ]; then
  echo "ルートFSが想定と異なります: $root_fstype。ROOT_FILESYSTEM_TYPEを修正して再生成してください。" >&2
  exit 1
fi
# ロググループとIAM権限はCDK側で事前に作成する。
dnf install -y amazon-cloudwatch-agent
install -d -m 755 /opt/aws/amazon-cloudwatch-agent/etc
cat > '${AGENT_CONFIG_PATH}' <<'PORTFOLIO_CLOUDWATCH_CONFIG'
${JSON.stringify(agentConfiguration, null, 2)}
PORTFOLIO_CLOUDWATCH_CONFIG
chmod 600 '${AGENT_CONFIG_PATH}'
# fetch-configは設定を検証し、既存のAgent設定を置き換えて再起動する。
/opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl \\
  -a fetch-config -m ec2 -s -c 'file:${AGENT_CONFIG_PATH}'
systemctl enable amazon-cloudwatch-agent
systemctl is-active --quiet amazon-cloudwatch-agent
/opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl -a status
`;
}
