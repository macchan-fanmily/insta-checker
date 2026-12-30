# insta-checker

iPhoneのSafariで開いたインスタグラムに、操作されたアカウントかもしれない手がかりを点数と理由で表示するユーザースクリプトの試作版です。プロパガンダかどうかの判定はしません。インスタグラムやMetaとは関係ありません。

## 入れ方

1. App Storeの無料アプリ「Userscripts」を入れ、Safariの機能拡張でオンにします。
2. Safariで次のURLを開きます。
   https://raw.githubusercontent.com/macchan-fanmily/insta-checker/main/insta-checker.user.js
3. そのままUserscriptsを開き、「Install」を押します。
4. Safariで `instagram.com` を開きます。

## 分かること

- 見た範囲で、同じ文面を複数のアカウントが投稿しているか
- フォローばかりが多いか
- 開設からの日数、改名の回数、自己紹介と所在国の食い違い、投稿の多さ（「このアカウントについて」を開くか、手で値を入れたとき）

点数の基準は仮の値です。始めたばかりの普通の人にも点が付くことがあります。

## 動き方

画面に出ている文字だけを読みます。インスタグラムへ通信を送らず、代わりにボタンを押すこともしません。記録は端末の中だけに置きます。
