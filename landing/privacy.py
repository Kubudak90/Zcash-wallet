"""The texts of celariwallet.com/privacy (build.py lays them out).

What is said about the extension is what its code does; the extension's own data notice
(src/screens/DataNotice.tsx in its repository) says the same in short, and the Chrome Web Store
form must agree with both. Change them together.

A section is (heading, [blocks]); a block is a paragraph, or a list of items. Backticks mark a
host name; [text](https://…) is a link.
"""

ISSUES = 'https://github.com/Kubudak90/Zcash-wallet/issues'
ADVISORIES = 'https://github.com/Kubudak90/Zcash-wallet/security/advisories/new'

PRIVACY = {
    'en': {
        'title': 'Privacy policy | Celari',
        'description': 'What the Celari browser extension and celariwallet.com do with your data.',
        'link': 'Privacy',
        'eyebrow': 'Privacy',
        'h1': 'Privacy policy',
        'updated': 'Last updated: 30 December 2026',
        'lede': 'This policy covers the Celari Zcash Wallet extension for Chrome and this website, celariwallet.com. It does not cover the separate web wallet at app.celariwallet.com. “We” are the makers of Celari.',
        'sections': [
            ('In short', [[
                'We receive none of your wallet data. The extension has no account, no analytics and no ads, and it never contacts a server of ours.',
                'To work, the extension connects to one Zcash server. By default that is a public server run by a third party; you can choose another.',
                'Your recovery phrase, your keys and your password are never sent anywhere.',
            ]]),
            ('What the extension keeps on your device', [
                'Encrypted with a key made from your password (AES-256-GCM, with PBKDF2-SHA256 at 600,000 rounds):',
                [
                    'your recovery phrase, or your viewing key if the wallet is view-only;',
                    'the wallet’s database: your addresses, balances, transactions and memos;',
                    'a payment that was built and is not settled yet.',
                ],
                'Not encrypted:',
                [
                    'your settings: language, server address, auto-lock time, whether balances are hidden and whether History fetches full transactions;',
                    'the wallet’s type, its starting block and when it was created;',
                    'short records of payment attempts: a random number, the time, the type, the result, the ID of a transaction that is not settled yet, and a fingerprint (a hash) of the payment’s details, against which somebody with access to this device could check a guess.',
                ],
                'Your password is not stored.',
            ]),
            ('What is sent to the Zcash server', [
                'The default server is `zcash-mainnet.chainsafe.dev`, a public server on ChainSafe’s domain. We do not run it. If you enter another server in Settings, the extension uses only that one. You can do this once the wallet is open; setup and the start of the first sync always use the default server. All connections use HTTPS. The server receives:',
                [
                    'your IP address, the time of each request, and the browser details that come with any web request;',
                    'your transparent addresses, on every sync (about every 30 seconds while the wallet is unlocked, also with the popup closed). They are asked about together, so the server can tell that they belong to one wallet;',
                    'the range of blocks the wallet downloads, which shows roughly when it was first used;',
                    'the payments you send, so that it can pass them on to the Zcash network, and until each is confirmed the question whether it is;',
                    'which transactions are yours, because by default the extension asks for your own transactions in full, to show their memos, recipients and fees.',
                ],
                'You can turn the last one off, under Settings, Privacy, “Fetch full transactions for History”, or while restoring a wallet. The server is then still asked about payments you sent until they are confirmed, and about activity on your transparent addresses.',
                'The server is never sent your recovery phrase, your keys, your password or your shielded balance, and it is not told who pays you in the shielded pool.',
                'The extension sends these only to show your balance and history and to make your payments. It asks for your agreement before you create or restore a wallet, and sends nothing before that. While the wallet is locked it sends nothing either, except to finish a payment that was already on its way. We cannot see or control what the operator of a server records. If that matters to you, use a server you trust, or run your own.',
            ]),
            ('What is public on the Zcash blockchain', [
                'Transparent addresses, and the amounts sent to and from them, are visible to everyone. In a shielded payment the recipient and the memo stay private. The amount does too, except when funds move from an older shielded pool (Orchard or Sapling) to the new one: that amount is visible. Shielding funds from several transparent addresses at once shows that they belong together. Nobody can remove a transaction from the blockchain once it is there.',
            ]),
            ('How data is used and shared', [
                'None of the wallet data described above reaches us, so we cannot read, sell or rent it. The extension handles it on your device and passes it on only to the Zcash server described above, and only as far as the wallet needs it to work. It is never used for advertising, for judging creditworthiness or for lending.',
                'The Chrome Web Store page lists this data by type: personally identifiable information (your transparent addresses), financial and payment information (balances and transactions), authentication information (your password, recovery phrase and viewing key, which stay on your device), personal communications (the memos in your transactions) and location (only your IP address, which the server sees; the extension never asks where you are).',
                'The use of information received from Google APIs will adhere to the Chrome Web Store User Data Policy, including the Limited Use requirements.',
            ]),
            ('The permissions the extension asks for', [
                [
                    'Storage: short-lived technical state while the browser is open, such as when to lock the wallet.',
                    'Alarms: to lock the wallet on time.',
                    'Offscreen: to run the wallet engine in a hidden page of the extension.',
                    'Access to one website, only if you enter your own Zcash server: Chrome asks you for that one host. The access stays until you remove it in Chrome’s settings for the extension.',
                ],
                'The extension does not read the pages you visit, your browsing history or your tabs.',
            ]),
            ('How long data is kept, and how to delete it', [
                'Data stays on your device until you delete it. In rare cases, for example when the disk is full, the browser can delete it on its own. “Remove wallet from this browser”, in Settings under “Danger zone” or on the lock screen under “I forgot my password”, deletes the recovery phrase or viewing key, the wallet’s database and the payment records. Your settings stay (language, auto-lock time, hidden balances, the History switch), except the server address, which goes back to the default. Removing the extension from Chrome deletes everything it stored.',
                'Write down your recovery phrase first. Without it nobody, including us, can bring your funds back.',
            ]),
            ('This website', [
                'celariwallet.com is delivered by Cloudflare, which processes your IP address and the request to do so. The home page also loads Ahrefs Web Analytics, which tells us how many people visit. It receives the page’s address, the page you came from, your language, browser, operating system and screen size, and which links you click on the page. According to [Ahrefs](https://docs.ahrefs.com/en/web-analytics/docs/introduction), it uses no cookies, works out your country and city from your IP address and then discards the address, and does not follow visitors from one day to the next. This privacy page does not load it.',
            ]),
            ('Changes and contact', [
                'When what we do with data changes, we change this page and its date. If the extension starts to handle data in a new way, it will tell you and ask you first.',
                f'Questions: [open an issue on GitHub]({ISSUES}). Issues are public, so never write your recovery phrase, addresses or transactions there. To report a security problem privately, use [GitHub’s private reporting]({ADVISORIES}).',
            ]),
        ],
    },
    'tr': {
        'title': 'Gizlilik politikası | Celari',
        'description': 'Celari tarayıcı eklentisi ve celariwallet.com verilerinle ne yapar.',
        'link': 'Gizlilik',
        'eyebrow': 'Gizlilik',
        'h1': 'Gizlilik politikası',
        'updated': 'Son güncelleme: 30 Aralık 2026',
        'lede': 'Bu politika, Chrome için Celari Zcash Wallet eklentisini ve bu siteyi, celariwallet.com’u kapsar. Ayrı bir uygulama olan app.celariwallet.com’daki web cüzdanını kapsamaz. “Biz”, Celari’yi yapanlarız.',
        'sections': [
            ('Kısaca', [[
                'Cüzdan verilerinin hiçbiri bize gelmez. Eklentide hesap, analitik ve reklam yoktur; eklenti bize ait hiçbir sunucuya bağlanmaz.',
                'Eklenti çalışmak için tek bir Zcash sunucusuna bağlanır. Varsayılan sunucu, üçüncü bir tarafın işlettiği herkese açık bir sunucudur; başka birini seçebilirsin.',
                'Kurtarma kelimelerin, anahtarların ve şifren hiçbir yere gönderilmez.',
            ]]),
            ('Eklentinin senin cihazında sakladıkları', [
                'Şifrenden üretilen bir anahtarla şifreli olanlar (AES-256-GCM; PBKDF2-SHA256, 600.000 tur):',
                [
                    'kurtarma kelimelerin ya da cüzdan yalnızca görüntüleme içinse görüntüleme anahtarın;',
                    'cüzdanın veritabanı: adreslerin, bakiyelerin, işlemlerin ve notların;',
                    'oluşturulmuş ama henüz sonuçlanmamış bir ödeme.',
                ],
                'Şifreli olmayanlar:',
                [
                    'ayarların: dil, sunucu adresi, otomatik kilit süresi, bakiyelerin gizli olup olmadığı ve Geçmiş’in işlemlerin tamamını getirip getirmediği;',
                    'cüzdanın türü, başlangıç bloğu ve oluşturulduğu zaman;',
                    'ödeme denemelerinin kısa kayıtları: rastgele bir numara, zaman, tür, sonuç, henüz sonuçlanmamış işlemin kimliği ve ödeme ayrıntılarının bir parmak izi (özeti). Bu cihaza erişen biri, bir tahminini bu parmak iziyle sınayabilir.',
                ],
                'Şifren saklanmaz.',
            ]),
            ('Zcash sunucusuna gönderilenler', [
                'Varsayılan sunucu, ChainSafe’in alan adındaki herkese açık `zcash-mainnet.chainsafe.dev` sunucusudur. Onu biz işletmiyoruz. Ayarlar’a başka bir sunucu girersen eklenti yalnızca onu kullanır. Bunu cüzdan açılınca yapabilirsin; kurulum ve ilk eşitlemenin başlangıcı hep varsayılan sunucuyla yapılır. Bütün bağlantılar HTTPS iledir. Sunucuya gidenler:',
                [
                    'IP adresin, her isteğin zamanı ve her web isteğiyle birlikte giden tarayıcı bilgileri;',
                    'her eşitlemede şeffaf adreslerin (cüzdan açıkken, küçük pencere kapalı olsa da yaklaşık 30 saniyede bir). Hepsi birlikte sorulduğu için sunucu bunların tek bir cüzdana ait olduğunu anlayabilir;',
                    'cüzdanın indirdiği blok aralığı; bu, cüzdanın ilk kez yaklaşık ne zaman kullanıldığını gösterir;',
                    'gönderdiğin ödemeler, sunucu onları Zcash ağına iletsin diye; eklenti ayrıca her birini onaylanana kadar sunucuya sorar;',
                    'hangi işlemlerin senin olduğu; çünkü eklenti varsayılan olarak not, alıcı ve ücretlerini göstermek için kendi işlemlerini tam olarak ister.',
                ],
                'Sonuncusunu Ayarlar, Gizlilik, “Geçmiş için işlemlerin tamamını getir” altından ya da cüzdanı geri yüklerken kapatabilirsin. O zaman da eklenti, gönderdiğin ödemeleri onaylanana kadar ve şeffaf adreslerindeki hareketleri sunucuya sormayı sürdürür.',
                'Kurtarma kelimelerin, anahtarların, şifren ve gizli bakiyen sunucuya hiç gönderilmez; gizli havuzda sana kimin ödeme yaptığı da ona söylenmez.',
                'Eklenti bunları yalnızca bakiyeni ve geçmişini göstermek ve ödemelerini yapmak için gönderir. Cüzdan oluşturmadan ya da geri yüklemeden önce onayını ister ve ondan önce hiçbir şey göndermez. Cüzdan kilitliyken de, zaten yola çıkmış bir ödemeyi tamamlamak dışında, bir şey göndermez. Bir sunucuyu işletenin ne kaydettiğini göremeyiz ve denetleyemeyiz. Bu senin için önemliyse güvendiğin bir sunucu kullan ya da kendininkini çalıştır.',
            ]),
            ('Zcash blok zincirinde herkese açık olanlar', [
                'Şeffaf adresler ve onlara gelen, onlardan giden tutarlar herkese görünür. Gizli bir ödemede alıcı ve not gizli kalır. Tutar da gizlidir; yalnızca para eski bir gizli havuzdan (Orchard ya da Sapling) yenisine geçerken geçen tutar görünür. Birden çok şeffaf adresteki parayı bir kerede gizli havuza aktarmak, bu adreslerin aynı cüzdana ait olduğunu gösterir. Zincire giren bir işlemi kimse silemez.',
            ]),
            ('Veriler nasıl kullanılır ve paylaşılır', [
                'Yukarıda anlatılan cüzdan verilerinin hiçbiri bize ulaşmaz; bu yüzden onları okuyamaz, satamaz ya da kiralayamayız. Eklenti bu verileri cihazında işler, yalnızca yukarıda anlatılan Zcash sunucusuna ve yalnızca cüzdanın çalışması için gerektiği kadar aktarır. Reklam, kredi değerlendirmesi ya da borç verme için asla kullanılmaz.',
                'Chrome Web Mağazası sayfası bu verileri türlerine göre listeler: kimliği tanımlayabilecek bilgiler (şeffaf adreslerin), finans ve ödeme bilgileri (bakiyelerin ve işlemlerin), kimlik doğrulama bilgileri (cihazından çıkmayan şifren, kurtarma kelimelerin ve görüntüleme anahtarın), kişisel iletişim (işlemlerindeki notlar) ve konum (yalnızca sunucunun gördüğü IP adresin; eklenti nerede olduğunu hiç sormaz).',
                'Google API’lerinden alınan bilgilerin kullanımı, Sınırlı Kullanım (Limited Use) koşulları dahil Chrome Web Mağazası Kullanıcı Verileri Politikası’na uyar.',
            ]),
            ('Eklentinin istediği izinler', [
                [
                    'Depolama (storage): tarayıcı açıkken, cüzdanın ne zaman kilitleneceği gibi kısa ömürlü teknik bilgiler.',
                    'Alarmlar (alarms): cüzdanı zamanında kilitlemek.',
                    'Ekran dışı sayfa (offscreen): cüzdan motorunu eklentinin gizli bir sayfasında çalıştırmak.',
                    'Tek bir siteye erişim, yalnızca kendi Zcash sunucunu girersen: Chrome o tek adres için sana sorar. Bu erişim, Chrome’un eklenti ayarlarından kaldırana kadar kalır.',
                ],
                'Eklenti gezdiğin sayfaları, tarama geçmişini ve sekmelerini okumaz.',
            ]),
            ('Veriler ne kadar kalır, nasıl silinir', [
                'Veriler, sen silene kadar cihazında kalır. Nadiren, örneğin disk dolduğunda, tarayıcı da onları kendiliğinden silebilir. Ayarlar’daki “Tehlikeli bölge” bölümünde ya da kilit ekranındaki “Şifremi unuttum” altında bulunan “Cüzdanı bu tarayıcıdan sil”, kurtarma kelimelerini ya da görüntüleme anahtarını, cüzdanın veritabanını ve ödeme kayıtlarını siler. Ayarların kalır (dil, otomatik kilit süresi, bakiyelerin gizliliği, Geçmiş seçimi); yalnızca sunucu adresi varsayılana döner. Eklentiyi Chrome’dan kaldırmak, sakladığı her şeyi siler.',
                'Önce kurtarma kelimelerini kağıda yaz. Onlar olmadan, biz dahil, kimse paranı geri getiremez.',
            ]),
            ('Bu site', [
                'celariwallet.com’u Cloudflare sunar ve bunun için IP adresini ve isteğini işler. Ana sayfa ayrıca kaç kişinin geldiğini bize gösteren Ahrefs Web Analytics’i yükler. Ona sayfanın adresi, geldiğin sayfa, dilin, tarayıcın, işletim sistemin, ekran boyutun ve sayfada hangi bağlantılara tıkladığın gider. [Ahrefs’e göre](https://docs.ahrefs.com/en/web-analytics/docs/introduction) çerez kullanmaz, IP adresinden ülkeni ve şehrini bulup adresi atar ve ziyaretçileri bir günden diğerine izlemez. Bu gizlilik sayfası onu yüklemez.',
            ]),
            ('Değişiklikler ve iletişim', [
                'Verilerle yaptıklarımız değişirse bu sayfayı ve tarihini değiştiririz. Eklenti verileri yeni bir biçimde işlemeye başlarsa önce sana söyler ve onayını ister.',
                f'Soruların için: [GitHub’da bir konu aç]({ISSUES}). Konular herkese açıktır; oraya kurtarma kelimelerini, adreslerini ya da işlemlerini asla yazma. Bir güvenlik sorununu gizlice bildirmek için [GitHub’ın özel bildirimini]({ADVISORIES}) kullan.',
            ]),
        ],
    },
}
