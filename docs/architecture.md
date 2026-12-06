```mermaid
flowchart TD
  subgraph Tokyo["東京 ap-northeast-1"]
    subgraph Net["VPC 10.0.0.0/16"]
      subgraph Pub["パブリックサブネット 10.0.1.0/24・1 AZ"]
        EC["EC2 / AL2023 / Apache / CloudWatch Agent"]
        Disk[("暗号化 EBS gp3 10 GiB")]
        EC --- Disk
      end
      EC -->|外向き HTTPS| IGW["Internet Gateway"]
    end
    IGW -->|アクセスログ・エラーログ| LOG["CloudWatch Logs / 2グループ / 7日保持"]
    IGW -->|メモリ・ルートディスク| CW["CloudWatch Metrics / 3 Alarms"]
    EC -. CPU 基本監視 .-> CW
    IGW -->|Agent が接続| SSM["Systems Manager"]
    CW -->|80%以上の継続超過| SNS["SNS / パラメータで通知先指定"]
    CW --> DASH["CloudWatch Dashboard / 3指標・アラーム状態"]
    SCH["EventBridge Scheduler / 既定DISABLED / JST 09:00"] -->|専用IAMロール / StartExecution / 入力空JSON| SF
    SF["Step Functions Standard / 手動・定期起動で共用"] -->|SendCommand・GetCommandInvocation| SSM
    SF -->|復旧成功・失敗| SNS
  end
  SNS -->|メール / 購読承認後| OP["運用者"]
  OP -->|Session Manager / Agent設定・障害試験| SSM
  OP -->|空入力で復旧開始| SF
```
