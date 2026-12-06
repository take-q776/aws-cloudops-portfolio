import { renderAgentSetup } from '../lib/monitoring-config';

// 既存EC2への手動適用用。AWS APIは呼ばず、スクリプトを標準出力に生成する。
process.stdout.write(renderAgentSetup());
