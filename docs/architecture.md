# AWS構成図

![ネットワーク・監視・通知・復旧の構成](architecture.png)

- [編集用 architecture.drawio](architecture.drawio)
- [SVG版](architecture.svg)
- [PNG版](architecture.png)

## 図の読み方

- VPC内の1 AZ・パブリックサブネットにEC2と暗号化EBSを配置する。EC2にはパブリックIPv4を割り当て、IGW経由でHTTPSを発信する。受信ポートは開放しない。
- 青はメトリクス、青緑はApacheログ、橙はアラーム通知、緑は復旧制御を示す。CPUはEC2標準、メモリ・ディスクとログはAgentが収集する。
- 運用者がStep Functionsを開始し、SSM Run Commandで起動・正常性確認を行う。GetCommandInvocationの実行結果を確認してからSNSで通知する。
- 紫の点線はSchedulerによる定期起動。既定ではDISABLEDで、アラームからの復旧開始は実装していない。

矢印は論理的な操作・データの流れを示す。SSMによる操作はEC2側Agentが開始する通信を使い、外部からの受信ポート開放を意味しない。CloudWatch、SSM、Step Functions等の管理サービスはVPCの外に配置している。

## 編集と表示

[diagrams.net](https://app.diagrams.net/)またはdraw.io対応エディターで`architecture.drawio`を開く。ネットワーク境界、各サービス、公式アイコン、ラベル、接続線を個別に編集できる。構成を更新する場合は、draw.ioからSVG・PNGもエクスポートし、READMEとこのページの画像を更新する。公開画像に実アカウントID・ARN・通知先を記入しない。

AWSアイコンは[AWS公式アーキテクチャアイコン](https://aws.amazon.com/architecture/icons/)の配布素材を使用し、図の内部へ埋め込んでいる。画像表示時の外部アイコン取得は不要。SVGとPNGは同じ配置から作成した。

実装の設定値は[詳細設計](detailed-design.md)、実機で確認した範囲は[試験結果](test-results.md)を参照する。
