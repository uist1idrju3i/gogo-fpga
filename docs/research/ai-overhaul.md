# AI 連携の改修方針

[調査の索引](../../RESEARCH.md#7-分割した調査) / [現行のエディターと AI](editor-and-ai.md) / [端末内補完](on-device-completion.md)

2026-11-29 にプロンプト、IDE 内のツール、モデルに渡す製品知識の改修方針を決めた。今回は[比較基準と評価課題](../experiments/S19-ai-evaluation.md)を追加する。以下は後続の実装方針で、現在の画面や送信内容を変更したという記録ではない。

## 決定したこと

| 項目 | 方針 |
| --- | --- |
| 変更提案 | 「変更の提案」「テストベンチ作成」「形式検証の性質」だけで適用を許す。それ以外で変更用の形式が返っても適用させない。適用できる場合も、利用者の選択、パス・差分・競合の検査、取り消しは維持する。 |
| 自動で含める文脈 | ボード・言語・工程と、製品の公開知識に限る。ファイル一覧、ファイル本文、ログ、プロジェクト固有の設定、履歴資料は、利用者が明示して追加する。利用者の依頼とシステム指示は確認本文に残す。 |
| MCP | IDE 内の読み取りツールを整理する。WebMCP は見送る。リモート MCP、MCP Apps、新しい外部接続先も、この改修には含めない。 |
| OpenRouter | 既定は `openrouter/auto` のままにする。実 API の試験は予算と送信条件を決め、別途承認を得るまで行わない。 |
| 端末内 AI | Chrome 内蔵 AI の補完だけを改善する。構造化出力は、比較で効果を確認できた場合だけ採用する。クラウドへの切り替えは加えない。 |
| 公開向けの知識 | 先に IDE 内部の知識カタログを整える。公開用の `llms.txt` を作るかは後で判断する。 |

送信先は現行どおり OpenRouter のみとする。利用者が確認した UTF-8 の本文をそのまま送り、資料の変更で確認を失効させる。鍵は認証以外に使わない。資料やツールの結果をシステム指示として扱わない。ツールの要求が来ても、書き込みや検証を実行しない。

## 変更前の動作と移行順

- [用途別のプロンプト](../../web/lib/ai-skills.mjs)は相談・説明・レビューに変更用のコードフェンスを出さないよう指示するが、[応答解析](../../web/lib/ai-structured.mjs)はこれらの用途でも従来のフェンスを解釈する。教師役と採点の講評は別の処理で、変更提案を解析しない。先に現行の挙動をテストで記録し、適用権限を変える変更と同時に期待値を更新する。
- [プロジェクト要約](../../web/lib/ai-project-summary.mjs)には選択していないファイルのパスとバイト数も含まれる。[履歴の圧縮](../../web/lib/ai-history.mjs)も過去の AI 応答に引用された本文までは消さない。明示した資料だけを渡す変更では、要約と履歴の両方を検査する。
- 知識カタログでは[ボードの定義](../../web/lib/boards.mjs)、[合成と配置配線](../../web/build-worker.js)、[形式検証の対応条件](formal-capabilities.md)など、製品で使う実装と固定版を優先する。たとえば 4K の LUTRAM 制約や 9K・20K の配置配線用と pack 用のデバイスの違いは、共通の名前から推測させない。ボード・言語・工程で項目を選び、出典と対象範囲を付ける。保守用の `ai-assist` スキルや AGENTS.md の全文は送らない。
- 教師役は段階を検査済みの値として扱い、リンクは実際に送った資料の行だけに付ける。講評はローカルの採点を変えない。補完は現在のファイルを端末内で使い、コードフェンスや余計な説明を挿入しない方法を比較する。

## 実装した内容と未検証の範囲

- 変更、テストベンチ、形式検証の用途だけで変更提案を解析する。応答が途中で切れた場合、拒否された場合、終了理由が形式に合わない場合は適用できない。
- 既定で添える文脈をボード、言語、工程と[公開知識](../../web/lib/ai-knowledge.mjs)に絞った。ファイル一覧、設定、本文、ログ、問題、会話は選んだ場合だけ送る。過去の回答に含まれる引用は、添付本文を圧縮する設定でも残る。
- 教師役の段階を依頼文とは別に送る。ヒントは短くし、次に確かめることを一つ示すよう求める。完全な解答を出さないことまでは保証しない。採点は従来どおり端末で行い、講評と分ける。
- [IDE 内の読み取り](../../web/lib/ai-read-tools.mjs)を OpenRouter の関数呼び出しから分けた。範囲はファイル一覧と選択可能なテキストだけで、実行や書き込みはしない。WebMCP、リモート MCP、公開索引は追加していない。既定は `openrouter/auto` のままとした。
- 端末内補完は言語を指定し、長すぎる候補は挿入しない。構造化出力は採用していない。OpenRouter の実 API、実際の Chrome 内蔵モデル、Tang Nano 実機は本リポジトリーでは試していない。

## 採否の根拠

外部資料は 2026-11-29 に確認した。対応表は設計の根拠として使い、本リポジトリーで動作を確認した証拠とは区別する。

- OpenRouter の[構造化出力](https://openrouter.ai/docs/guides/features/structured-outputs)と[経路選択](https://openrouter.ai/docs/guides/routing/provider-selection)では、対応するパラメーターを要求できる。ただし、厳密なスキーマの実効性は配信元によって異なるので、アプリでも形式と許可を検査する。[関数呼び出し](https://openrouter.ai/docs/guides/features/tool-calling)はクライアントがツールを実行する仕組みであり、現在の IDE の `list_files` / `read_file` は MCP の公開口ではない。
- [MCP 2026-07-28](https://blog.modelcontextprotocol.io/posts/2026-07-28/) はセッションに依存しないコアに変わった。[WebMCP の草案](https://webmachinelearning.github.io/webmcp/)と [Chrome の更新記録](https://developer.chrome.com/docs/ai/webmcp/updates)は、ページがツールを公開する別の仕組みを扱う。公開後に外部エージェントが結果をどこへ送るかは IDE では制御できない。現状の機能に WebMCP を加えなくても、読み取りの上限と承認は整備できる。
- [Chrome の Prompt API](https://developer.chrome.com/docs/ai/prompt-api)では、対応するデスクトップ環境で端末内モデルを使える。[JSON Schema による形式制約](https://developer.chrome.com/docs/ai/structured-output-for-prompt-api)で形式を限定できても、HDL の正しさは保証できない。候補の品質と待ち時間を現在のテキスト形式と比べる。
- [OpenAI の推論モデル向け指針](https://developers.openai.com/api/docs/guides/reasoning-best-practices)、[Anthropic の指針](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices)、[Gemini の指針](https://ai.google.dev/gemini-api/docs/prompting-strategies)を参照した。用途の目的と回答の条件は短く明示し、例を増やす場合は評価で効果を確かめる。
- [VerilogEval](https://github.com/nvlabs/verilog-eval) は補完と仕様からの RTL を別の課題にし、シミュレーションで動作を比べる。[VHDLSuite](https://arxiv.org/abs/2606.13735)（2026-06）は VHDL の型や宣言を含めた評価の参考になる。課題はそのまま取り込まず、この IDE の4ボードと対応する工程に合わせて自作する。[Apicula の配置配線資料](https://github.com/YosysHQ/apicula/wiki/Nextpnr%E2%80%90Himbaechel-Gowin)は、各ツールの引数を混同しないための参考にする。
- [llms.txt の提案](https://www.answer.ai/posts/2024-09-03-llmstxt)は公開文書の索引で、モデルへの送信許可を決めるものではない。[Agent Skills 仕様](https://agentskills.io/specification)の保守手順と、利用者が確認して送る製品知識は分ける。
