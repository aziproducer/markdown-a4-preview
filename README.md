# Markdown A4 Preview

`yzane/vscode-markdown-pdf` の PDF 出力結果にできるだけ寄せながら、VS Code 上で A4 ページ単位のプレビューと改ページ編集を行うための拡張です。

この拡張は `markdown-pdf` の代替ではなく、追加拡張として動きます。PDF 出力そのものは `Markdown PDF` 拡張へ委譲します。

## 主な機能

- Markdown を A4 ページ単位でリアルタイムにプレビュー
- `markdown-pdf` の margin / scale / styles / highlight 設定を反映
- プレビュー上の位置を見ながら改ページを挿入
- 最寄り改ページ削除 / 全改ページ削除
- フォントサイズと行間を `markdown-pdf` 用 CSS に保存して、プレビューと PDF 出力をそろえる
- ツールバーから Markdown 保存
- ツールバーから `Markdown PDF: Export (pdf)` 実行
- エディタ右クリックメニューから同じ操作を実行

## 前提

- VS Code 1.85 以上
- Markdown ファイル
- PDF 出力には `yzane.markdown-pdf` 拡張が必要

`Markdown PDF` が未導入の状態で PDF 出力を押すと、インストールを促す案内を表示します。

## 使い方

1. Markdown ファイルを開く
2. コマンドまたは右クリックから `A4プレビューを開く`
3. プレビュー上で改ページ位置を確認する
4. ツールバーの `改ページ挿入` または右クリックから改ページを入れる
5. 必要に応じて `保存`、`Markdown PDF: Export (pdf)` を実行する

## 右クリックメニュー

- A4プレビューを開く
- 改ページを挿入
- 改ページを削除（最寄り）
- 全ての改ページを削除
- Markdownを保存
- Markdown PDF: Export (pdf)

## A4プレビュー上の操作

- `保存`: 現在の Markdown を保存
- `PDF出力`: `Markdown PDF` 拡張で PDF を出力
- `改ページ挿入`: 現在の選択位置に近い場所へ改ページを追加
- `最寄り削除`: 最も近い改ページを削除
- `全削除`: 全ての改ページを削除
- `設定`: `markdown-pdf` のマージン、スケール、フォントサイズ、行間を調整

## 設定の考え方

この拡張は `markdown-pdf` の設定を正として扱います。

- 余白やスケールは `markdown-pdf` の設定値を利用します
- フォントサイズと行間は、管理用 CSS として `.vscode/markdown-pdf.typography.css` に保存します
- 追加 CSS は `markdown-pdf.styles` に登録されている内容を順に反映します

## 制約

- 見た目は `markdown-pdf` に寄せていますが、ページ分割は独自計測なので完全一致ではありません
- 特に複雑な表、画像、印刷専用 CSS では PDF と差が出る場合があります
- PDF 出力は `markdown-pdf` 本体のコマンドを呼び出すため、対象 Markdown エディタへフォーカスを戻してから実行します

## 関連拡張

- [yzane/vscode-markdown-pdf](https://github.com/yzane/vscode-markdown-pdf)

## ライセンス

このリポジトリにはまだ `LICENSE` ファイルを同梱していません。
