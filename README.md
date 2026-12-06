# AWS CloudOps ポートフォリオ

AWS CDK v2とTypeScriptで、EC2上のApacheを監視・復旧する環境を構築しました。
Step FunctionsからSSM Run Commandを実行し、終了コードとHTTP応答を確認してからSNSで復旧結果を通知します。

Apacheの手動復旧、CPUアラームからのSNS通知、Step Functionsによる復旧を検証しました。

[構成図・設計理由・障害試験結果・デプロイ手順を見る](docs/test-results.md)
- [IAM変更の理由と実機回帰手順（未実施）](docs/iam-regression.md)
