// Türkçe metinler. Anahtarların kaynağı en.ts; bu dosya hepsini içermek zorundadır (tip denetimi).

import type { MessageKey } from './en';

export const tr: Record<MessageKey, string> = {
  'common.continue': 'Devam',
  'common.back': 'Geri',
  'common.cancel': 'Vazgeç',
  'common.copy': 'Kopyala',
  'common.copied': 'Kopyalandı',
  'common.close': 'Kapat',
  'common.password': 'Şifre',
  'common.details': 'Ayrıntılar',
  'common.genericError': 'Bir şeyler ters gitti.',
  'common.viewHistory': 'Geçmişte gör',
  'common.amountHidden': 'tutar gizlendi',
  'common.on': 'Açık',
  'common.off': 'Kapalı',
  'common.otherTab':
    'Celari bu tarayıcının başka bir sekmesinde ya da penceresinde bir cüzdanı açık tutuyor. Orada kilitle ya da kapat, sonra tekrar dene. Hiçbir şey değiştirilmedi.',

  'boot.loading': 'Zcash motoru hazırlanıyor…',
  'boot.errorTitle': 'Celari başlatılamadı',
  'boot.errorIsolation':
    'Bu tarayıcı Celari’nin ihtiyaç duyduğu çoklu iş parçacığı desteğini (SharedArrayBuffer) sunmuyor ya da sayfa gerekli güvenlik başlıklarıyla sunulmuyor. Güncel bir Chrome, Firefox, Edge veya Safari deneyin.',
  'boot.retry': 'Tekrar dene',

  'welcome.eyebrow': 'Zcash cüzdanı',
  'welcome.tagline': 'Zcash için açık kaynak, *gizlilik öncelikli* tarayıcı cüzdanı.',
  'welcome.create': 'Yeni cüzdan oluştur',
  'welcome.restore': 'Var olan cüzdanı geri yükle',
  'welcome.pillar1': 'Anahtarların tarayıcından çıkmaz, şifreyle kilitlenir',
  'welcome.pillar2': 'Varsayılan olarak gizli (shielded) adres',
  'welcome.pillar3': 'Açık kaynak · Token yok · Airdrop vaadi yok',
  'welcome.getStarted': 'Başlayalım',
  'welcome.getStartedSub': 'Celari’yi bu tarayıcıda kur.',
  'welcome.createSub': 'Şifrenle kilitlenen 24 yeni kurtarma kelimesi.',
  'welcome.restoreSub': 'Kurtarma kelimeleri · Sadece izleme',
  'welcome.footer': 'MIT / Apache-2.0 · ChainSafe WebZjs tabanlı',

  'flow.step': 'Adım {n} / {total}',

  'create.seedTitle': 'Kurtarma kelimelerin',
  'create.seedIntro': 'Bu 24 kelime cüzdanının tek yedeği. Sırasıyla kağıda yaz ve güvenli bir yerde sakla.',
  'create.seedWarn1': 'Kimseyle paylaşma. Celari dahil hiç kimse bu kelimeleri senden istemez.',
  'create.seedWarn2': 'Ekran görüntüsü alma, buluta veya mesajlara kaydetme.',
  'create.seedWarn3': 'Kelimeleri kaybedersen paran kurtarılamaz.',
  'create.seedWarn4':
    'Celari bu cüzdanı yalnızca bu tarayıcıda tutar ve tarayıcı onu kendiliğinden silebilir: Safari, Celari açılmadan geçen 7 günlük kullanımdan sonra (Celari Ana Ekran’a eklenmediyse), her tarayıcı da disk dolduğunda ya da site verileri temizlendiğinde. O zaman paranı geri almanın tek yolu bu kelimelerdir.',
  'create.reveal': 'Kelimeleri göster',
  'create.wroteDown': 'Kelimeleri sırasıyla kağıda yazdım',
  'create.verifyTitle': 'Yedeğini doğrula',
  'create.verifyIntro': 'Yazdığın kağıda bakarak şu kelimeleri gir:',
  'create.wordN': '{n}. kelime',
  'create.verifyError': 'Kelimeler eşleşmedi. Kağıdını kontrol et.',

  'password.title': 'Şifre belirle',
  'password.intro':
    'Bu şifre cüzdanını bu tarayıcıda kilitler. Unutursan cüzdanı kurtarma kelimelerinle yeniden yükleyebilirsin.',
  'password.introView':
    'Bu şifre cüzdanını bu tarayıcıda kilitler. Unutursan cüzdanı görüntüleme anahtarınla (uview1…) yeniden ekleyebilirsin.',
  'password.repeat': 'Şifre (tekrar)',
  'password.mismatch': 'Şifreler aynı değil.',
  'password.tooShort': 'En az {n} karakter olmalı.',
  'password.strength.weak': 'Zayıf',
  'password.strength.fair': 'Orta',
  'password.strength.strong': 'Güçlü',
  'password.finish': 'Cüzdanı oluştur',
  'password.creating': 'Cüzdan oluşturuluyor…',
  'password.walletExists':
    'Bu arada başka bir sekme bu tarayıcıya bir cüzdan ekledi; bu yüzden bu cüzdan kaydedilmedi ve hiçbir şey değiştirilmedi. O cüzdanı açmak için sayfayı yenile. Yerine bunu koymak istersen önce onu kilit ekranından ya da Ayarlar’dan kaldır.',
  'password.serverNotAnswering':
    'Sunucu yanıt vermedi; Celari ağın hangi blokta olduğunu bilemediği için cüzdanı henüz oluşturmadı. Bağlantını kontrol edip tekrar dene.',

  'restore.title': 'Cüzdanı geri yükle',
  'restore.modeSeed': 'Kurtarma kelimeleri',
  'restore.modeView': 'Sadece izleme',
  'restore.seedLabel': 'Kurtarma kelimeleri (12–24 kelime, boşlukla ayrılmış)',
  'restore.seedInvalid': 'Bu geçerli bir kurtarma kelimesi dizisi değil. Yazımı ve kelime sayısını kontrol et.',
  'restore.viewLabel': 'Görüntüleme anahtarı (uview1…)',
  'restore.viewHelp':
    'Sadece izleme modunda bakiyeni ve geçmişini görürsün ama para gönderemezsin. Bu anahtarın harcama yetkisi yoktur.',
  'restore.viewInvalid': 'Bu geçerli bir ana ağ görüntüleme anahtarı değil.',
  'restore.birthdayTitle': 'Cüzdanı ilk ne zaman kullandın?',
  'restore.birthdayHelp': 'Eşitleme bu tarihten başlar. Emin değilsen biraz daha eski bir ay seç.',
  'restore.birthdayMonth': 'Ay',
  'restore.birthdayPlaceholder': 'YYYY-AA',
  'restore.birthdayInvalid': 'Ayı 2023-05 ya da 05.2023 biçiminde, 2018-10 ile bu ay arasında gir.',
  'restore.longScan':
    '{month} ile başlamak yaklaşık {blocks} blok taramak demek. İlk tarama saatler sürebilir (2022’den ya da 2023 başından yaklaşık bir gün) ve birkaç GB bellek ister; cüzdan her kilitlendiğinde de duraklar. Cüzdanın daha sonraki bir aydan önce kullanılmadığından eminsen, emin olduğun en son ayı seç.',
  'restore.birthdayUnknown': 'Bilmiyorum',
  'restore.birthdayUnknownHelp':
    'Celari Ekim 2018’deki Sapling başlangıcından itibaren tarar, böylece hiçbir ödeme kaçmaz. İlk tarama bir gün sürebilir, birkaç GB bellek ister ve cüzdan her kilitlendiğinde duraklar.',
  'restore.birthdayHeight': 'Eşitleme {height}. bloktan başlayacak.',
  'restore.storageNote':
    'Celari bu cüzdanı yalnızca bu tarayıcıda tutar ve tarayıcı onu kendiliğinden silebilir: Safari, Celari açılmadan geçen 7 günlük kullanımdan sonra (Celari Ana Ekran’a eklenmediyse), her tarayıcı da disk dolduğunda ya da site verileri temizlendiğinde. Kurtarma kelimelerini sakla: o zaman geri dönmenin tek yolu onlardır.',
  'restore.storageNoteView':
    'Celari bu cüzdanı yalnızca bu tarayıcıda tutar ve tarayıcı onu kendiliğinden silebilir: Safari, Celari açılmadan geçen 7 günlük kullanımdan sonra (Celari Ana Ekran’a eklenmediyse), her tarayıcı da disk dolduğunda ya da site verileri temizlendiğinde. Görüntüleme anahtarını sakla: cüzdanı yeniden eklemenin tek yolu odur.',
  'restore.historyEnhancementHelp':
    'Açıkken geri yüklemeden sonra Celari geçmiş işlemlerinin her birini sunucudan tam olarak ister (notlar, alıcılar ve ücretler); sunucu böylece hangi işlemlerin senin olduğunu öğrenir. Kapalıyken Geçmiş’te notlar görünmez ve geçmiş ödemeler yalnızca net tutarlarıyla görünür. Bunu daha sonra Ayarlar > Gizlilik’ten değiştirebilirsin.',

  'unlock.title': 'Cüzdanın kilitli',
  'unlock.button': 'Kilidi aç',
  'unlock.unlocking': 'Açılıyor…',
  'unlock.wrongPassword': 'Şifre yanlış.',
  'unlock.forgot': 'Şifremi unuttum',
  'unlock.enterHint': 'Kilidi açmak için {key} tuşuna bas',
  'unlock.forgotHelp':
    'Şifreyi kurtarmanın yolu yok. Cüzdanı bu tarayıcıdan silip kurtarma kelimelerinle yeniden yükleyebilirsin.',
  'unlock.forgotHelpView':
    'Şifreyi kurtarmanın yolu yok. Cüzdanı bu tarayıcıdan silip görüntüleme anahtarınla (uview1…) yeniden ekleyebilirsin.',
  'unlock.autoLocked': '{n} dakika işlem yapılmadığı için otomatik olarak kilitlendi.',
  'unlock.autoLockedHidden': 'Bu sekme 1 dakika arka planda kaldığı için otomatik olarak kilitlendi.',
  'unlock.serverCustom': 'Sunucu: {host} (varsayılan değil). Kilidi açınca eşitleme bu sunucu üzerinden yapılır.',
  'unlock.serverInvalid': 'Kayıtlı sunucu adresi geçerli değil; hiçbir yere bağlanılmıyor.',
  'unlock.useDefaultServer': 'Varsayılan sunucuyu kullan',
  'unlock.softLocked':
    'Eşitleme, ilerlemesi kaydedilene kadar arka planda sürüyor; böylece uzun bir geri yükleme boşa gitmez.',
  'unlock.upgradeRescan':
    'Celari yeni Zcash ağ kuralları için güncellendi ve bu cüzdanı başlangıç bloğundan itibaren yeniden tarıyor. Bu biraz sürebilir; tarama cüzdan açıkken sürer. Paran güvende.',
  'unlock.dbUnreadable':
    'Celari bu cüzdanın kayıtlı verilerini okuyamadı, bu yüzden hiçbir şeyi değiştirmedi; paran güvende. Sayfayı yenileyip tekrar dene. Sorun sürerse cüzdanı bu tarayıcıdan silip kurtarma kelimelerinle yeniden yükleyebilirsin.',
  'unlock.dbUnreadableView':
    'Celari bu cüzdanın kayıtlı verilerini okuyamadı, bu yüzden hiçbir şeyi değiştirmedi. Sayfayı yenileyip tekrar dene. Sorun sürerse cüzdanı bu tarayıcıdan silip görüntüleme anahtarınla (uview1…) yeniden ekleyebilirsin.',
  'unlock.dbNewer':
    'Bu cüzdan, şu an çalışan sürümden daha yeni bir Celari sürümüyle kaydedilmiş; bu sürüm onu açamıyor. Hiçbir şey değiştirilmedi, paran güvende. Yeni sürümü almak için sayfayı yenile.',
  'unlock.walletMismatch':
    'Bu tarayıcıda kayıtlı cüzdan verileri birbiriyle uyuşmuyor: değiştirilmiş, belki başka biri tarafından. Hiçbir şey açılmadı ya da değiştirilmedi. Cüzdanı bu tarayıcıdan silip kendi kurtarma kelimelerinle yeniden yükle.',
  'unlock.walletMismatchView':
    'Bu tarayıcıda kayıtlı cüzdan verileri birbiriyle uyuşmuyor: değiştirilmiş, belki başka biri tarafından. Hiçbir şey açılmadı ya da değiştirilmedi. Cüzdanı bu tarayıcıdan silip kendi görüntüleme anahtarınla (uview1…) yeniden ekle.',
  'unlock.rebuildTitle': 'Bu cüzdan yeniden oluşturulsun mu?',
  'unlock.rebuildMissing': 'Bu cüzdanın kayıtlı verileri eksik.',
  'unlock.rebuildOldFormat': 'Bu cüzdanın kayıtlı verileri Celari’nin eski bir sürümüyle yazılmış.',
  'unlock.rebuildConsent':
    'Celari bunu cüzdanla birlikte saklanan kurtarma kelimelerinden yeniden oluşturup zinciri {height}. bloktan itibaren yeniden tarayabilir; bu bir saati aşabilir. Bunu beklemiyorsan biri bu cüzdanı değiştirmiş olabilir: yeniden oluşturma; cüzdanı silip kendi kurtarma kelimelerinle yeniden yükle. Yeniden oluşturmak için şifreni tekrar gir.',
  'unlock.rebuildConsentView':
    'Celari bunu cüzdanla birlikte saklanan görüntüleme anahtarından yeniden oluşturup zinciri {height}. bloktan itibaren yeniden tarayabilir; bu bir saati aşabilir. Bunu beklemiyorsan biri bu cüzdanı değiştirmiş olabilir: yeniden oluşturma; cüzdanı silip kendi görüntüleme anahtarınla yeniden ekle. Yeniden oluşturmak için şifreni tekrar gir.',
  'unlock.rebuildButton': 'Yeniden oluştur ve tara',

  'upgrade.rescanning':
    'Celari yeni Zcash ağ kuralları için güncellendi ve bu cüzdanı başlangıç bloğundan itibaren yeniden tarıyor. Bu biraz sürebilir, eski bir cüzdanda bir saati aşabilir; tarama yalnızca Celari’nin kilidi açıkken ilerler: cüzdan kilitlendiğinde ({minutes} dakika işlem yapılmayınca ya da sekme 1 dakika arka planda kalınca) durur, kilidi açınca devam eder. Bitene kadar bu sekmeyi açık ve önde tut ya da Ayarlar’dan otomatik kilit süresini uzat. Paran güvende; bakiye ve geçmiş tarama ilerledikçe tamamlanır.',
  'upgrade.vaultV1':
    'Celari bu cüzdanın kurtarma kelimelerinin saklanma biçimini güncelledi. Bunu yalnızca bir kez görürsün, o da cüzdan {date} tarihinde ya da daha önce Celari ile oluşturulduysa ve o günden beri açılmadıysa. Bu cüzdanı bu tarayıcıda {date} sonrasında açtıysan biri onu değiştirmiş olabilir: Al ekranındaki adresi daha önce kullandığın bir adresle karşılaştır ya da cüzdanı silip kendi kurtarma kelimelerinle yeniden yükle.',
  'upgrade.vaultV1View':
    'Celari bu cüzdanın görüntüleme anahtarının saklanma biçimini güncelledi. Bunu yalnızca bir kez görürsün, o da cüzdan {date} tarihinde ya da daha önce Celari’ye eklendiyse ve o günden beri açılmadıysa. Bu cüzdanı bu tarayıcıda {date} sonrasında açtıysan biri onu değiştirmiş olabilir: Al ekranındaki adresi daha önce kullandığın bir adresle karşılaştır ya da cüzdanı silip kendi görüntüleme anahtarınla yeniden ekle.',
  'upgrade.vaultV1Dismiss': 'Anladım',

  // İsteğe bağlı onarım taraması (denetim 2026-11-14, REPAIR): öneri, onayı ve ardından gelen tarama.
  'repair.offer.conflict':
    'Celari bu cüzdanı eşitleyemiyor: kaydettiği zincir verileri sunucunun bildirdikleriyle uyuşmuyor, bu yüzden her eşitleme başarısız oluyor. Paran güvende. Yanlış zincir bildiren bir sunucu da aynı hataya yol açar: önce Ayarlar’dan güvendiğin başka bir sunucu seç. Eşitleme orada da başarısız olursa cüzdanı onarmak onu yeniden tarar; bu, sorunu düzeltir.',
  'repair.offer.range':
    'Bu cüzdanın kayıtlı verilerinde geçerli hiçbir Zcash zincirinde bulunamayacak tutarlar var; bu yüzden Celari bakiyeyi hesaplayamıyor ve kayıtlı cüzdanın üzerine hiçbir şey kaydetmiyor. Paran güvende. Böyle tutarlar bir sunucudan gelir: önce Ayarlar’dan güvendiğin başka bir sunucu seç, sonra cüzdanı onar; onarım cüzdanı yeniden tarar ve sorunu düzeltir.',
  'repair.offer.summary':
    'Celari bu cüzdanın bakiyesini kayıtlı verilerinden hesaplayamıyor; bu yüzden bakiye gösterilmiyor ve Celari bunu yapabilene kadar kayıtlı cüzdanın üzerine hiçbir şey kaydetmiyor. Paran güvende. Cüzdanı onarmak onu yeniden tarar; bu, sorunu düzeltebilir.',
  'repair.offer.stuck':
    'Eşitleme 30 dakikadan uzun süredir aynı hatayla başarısız oluyor ve hiç ilerlemiyor. Çoğu zaman neden sunucudur: önce Ayarlar’dan güvendiğin başka bir sunucu seç. Eşitleme orada da başarısız olursa cüzdanı onarmak onu yeniden tarar; bu, sorunu düzeltebilir. Paran güvende.',
  'repair.openSettings': 'Ayarları aç',
  'repair.open': 'Bu cüzdanı onar…',
  'repair.confirmTitle': 'Bu cüzdan onarılsın mı?',
  'repair.confirmIntro':
    'Celari bu cüzdan için zinciri {height}. bloktan itibaren yeniden tarayacak. Sen onaylayana kadar hiçbir şey değişmez.',
  'repair.kept':
    'Korunur: hesapların ve adreslerin, gönderdiğin ödemeler ve notları, bu cüzdanın oluşturduğu geçmiş.',
  'repair.dropped':
    'Silinir ve taramayla yeniden oluşturulur: aldığın ödemeler ve bakiyelerin, bir de sunucunun bildirdiği şeffaf paran.',
  'repair.balance':
    'Bakiyen önce sıfır görünür, tarama ilerledikçe tamamlanır. Şeffaf paran ilk eşitlemede geri gelir.',
  'repair.duration':
    'Tarama {height}. bloktan başlar ve eski bir cüzdanda bir saati aşabilir. Yalnızca Celari’nin kilidi açıkken ilerler.',
  'repair.spending': 'Gönderme ve gizliye aktarma, tarama bitene kadar bekler.',
  'repair.copy': 'Cüzdan verilerinin şimdiki hâlinin bir kopyası, tarama bitene kadar bu tarayıcıda saklanır.',
  'repair.confirm': 'Onar ve yeniden tara',
  'repair.running': 'Onarılıyor…',
  'repair.failed': 'Cüzdan onarılmadı. Hiçbir şey değiştirilmedi: cüzdan eskisi gibi duruyor.',
  'repair.rescanning':
    'Bu cüzdan onarıldı ve {height}. bloktan itibaren yeniden taranıyor. Bakiyen önce sıfır görünür, tarama ilerledikçe tamamlanır; şeffaf paran ilk eşitlemede geri gelir. Gönderme ve gizliye aktarma tarama bitene kadar bekler. Tarama yalnızca Celari’nin kilidi açıkken ilerler: cüzdan kilitlendiğinde ({minutes} dakika işlem yapılmayınca ya da sekme 1 dakika arka planda kalınca) durur, kilidi açınca devam eder. Paran güvende.',
  'repair.rescanningView':
    'Bu cüzdan onarıldı ve {height}. bloktan itibaren yeniden taranıyor. Bakiye önce sıfır görünür, tarama ilerledikçe tamamlanır; şeffaf para ilk eşitlemede geri gelir. Tarama yalnızca Celari’nin kilidi açıkken ilerler: cüzdan kilitlendiğinde ({minutes} dakika işlem yapılmayınca ya da sekme 1 dakika arka planda kalınca) durur, kilidi açınca devam eder.',
  'repair.rescanningLocked':
    'Bu cüzdan onarıldı ve başlangıç bloğundan itibaren yeniden taranıyor. Tarama cüzdan açıkken sürer. Paran güvende.',
  'repair.spendWait': 'Cüzdan onarımdan sonra yeniden taranıyor. Tarama bitince devam edebilirsin.',
  'repair.unlock.conflict': 'Celari bu cüzdanın kayıtlı verilerini açamıyor: içindeki zincir kayıtları birbiriyle çelişiyor.',
  'repair.unlock.range':
    'Celari bu cüzdanın kayıtlı verilerini açamıyor: içinde geçerli hiçbir Zcash zincirinde bulunamayacak tutarlar var.',
  'repair.unlockConsent':
    'Celari bunu onarabilir: verileri cüzdanla birlikte saklanan kurtarma kelimelerinden yeniden oluşturup zinciri {height}. bloktan itibaren yeniden tarar; bu bir saati aşabilir. Hesapların kalır; ödemeler, bakiyeler ve geçmiş, tarama onları buldukça geri gelir. Bakiye önce sıfır görünür, şeffaf paran ilk eşitlemede geri gelir; gönderme ve gizliye aktarma tarama bitene kadar bekler. Kayıtlı verilerin şimdiki hâlinin bir kopyası o zamana kadar bu tarayıcıda saklanır. Bunu beklemiyorsan biri bu cüzdanı değiştirmiş olabilir: onarma; cüzdanı silip kendi kurtarma kelimelerinle yeniden yükle. Onarmak için şifreni tekrar gir.',
  'repair.unlockConsentView':
    'Celari bunu onarabilir: verileri cüzdanla birlikte saklanan görüntüleme anahtarından yeniden oluşturup zinciri {height}. bloktan itibaren yeniden tarar; bu bir saati aşabilir. Hesapların kalır; ödemeler, bakiyeler ve geçmiş, tarama onları buldukça geri gelir. Bakiye önce sıfır görünür, şeffaf para ilk eşitlemede geri gelir. Kayıtlı verilerin şimdiki hâlinin bir kopyası tarama bitene kadar bu tarayıcıda saklanır. Bunu beklemiyorsan biri bu cüzdanı değiştirmiş olabilir: onarma; cüzdanı silip kendi görüntüleme anahtarınla yeniden ekle. Onarmak için şifreni tekrar gir.',
  'repair.unlockButton': 'Onar ve aç',

  'nav.home': 'Bakiye',
  'nav.receive': 'Al',
  'nav.send': 'Gönder',
  'nav.history': 'Geçmiş',
  'nav.settings': 'Ayarlar',
  'nav.lock': 'Kilitle',
  'nav.network': 'Ana ağ',

  'sync.starting': 'Ağa bağlanılıyor…',
  'sync.syncing': 'Eşitleniyor · {blocks} blok kaldı',
  'sync.syncingOne': 'Eşitleniyor · 1 blok kaldı',
  'sync.upToDate': 'Güncel · blok {height}',
  'sync.behindNetwork': '{height}. bloğa kadar tarandı · ağın gerisinde',
  'sync.error': 'Bağlantı sorunu · yeniden denenecek',
  'sync.stopped': 'Durdu · yeniden yüklemek gerekiyor',
  'sync.stalled':
    'Eşitleme 10 dakikadır ilerlemiyor. Yavaş bir bağlantı buna yol açabilir; böyle sürerse Celari’yi yeniden yükle. Şimdiye kadar kaydedilen her şey duruyor.',
  'engine.stopped':
    'Celari’nin cüzdan motoru durdu (belleği yetmedi ya da iç bir hata oluştu) ve bu sekmede devam edemiyor. Paran güvende; şimdiye kadar kaydedilen her şey duruyor. Kaldığı yerden sürmesi için Celari’yi yeniden yükle.',
  'engine.reload': 'Celari’yi yeniden yükle',
  'engine.reloadPending': 'Celari, ödeme bitince yeniden yüklenecek (en fazla 5 dakika).',
  'data.summaryProblem':
    'Celari bu cüzdanın bakiyesini kayıtlı verilerinden hesaplayamıyor; bu yüzden bakiye gösterilmiyor ve Celari bunu yapabilene kadar kayıtlı cüzdanın üzerine hiçbir şey kaydetmiyor. Paran güvende.',
  'sync.firstSyncNote': 'Eşitleme sürüyor. Bitene kadar bakiye eksik görünebilir.',

  'network.outdatedTitle': 'Celari Zcash ağının gerisinde kaldı',
  'network.outdatedText':
    'Zcash ağı, Celari’nin bu sürümünün henüz desteklemediği kurallara geçti: {upgrade}. Güncelleme gelene kadar gönderme ve gizliye aktarma kapalı, çünkü bu sürümün hazırladığı her işlemi ağ reddeder. Anahtarların ve paran güvende.',
  'network.unreachable': 'Celari ağ sürümünü doğrulayamadı. Doğrulayana kadar gönderme ve gizliye aktarma kapalı kalır.',
  'network.serverBehind':
    'Celari’nin kullandığı sunucu Zcash ağının gerisinde. Ayarlar’dan güvendiğin başka bir sunucu seç. O zamana kadar gönderme ve gizliye aktarma kapalı kalır.',
  'network.serverBehindClock':
    'Celari’nin kullandığı sunucu, bu cihazın tarih ve saatine göre olması gerekenden eski bir zincir bildiriyor. Ya bu cihazın saati ileride (tarih ve saat ayarlarını kontrol et) ya da sunucu Zcash ağının gerisinde (Ayarlar’dan güvendiğin başka bir sunucu seç). O zamana kadar gönderme ve gizliye aktarma kapalı kalır.',
  'network.upcoming':
    '{height}. blokta ağ {upgrade} kurallarına geçiyor; Celari’nin bu sürümü bunu desteklemiyor. O andan itibaren Celari güncellenene kadar gönderme ve gizliye aktarma kapanır.',

  'home.total': 'Toplam bakiye',
  'home.balanceWaiting': 'Bakiyen eşitleme ilerledikçe görünür',
  'home.balanceStopped': 'Bakiyen Celari yeniden yüklenince görünür',
  'home.hideBalances': 'Bakiyeleri gizle',
  'home.shielded': 'Gizli',
  'home.shieldedHelp':
    'Ironwood + Orchard + Sapling. Bir havuzdan diğerine geçen değer dışında tutar ve taraflar zincirde görünmez.',
  'home.transparent': 'Şeffaf',
  'home.transparentHelp': 'Zincirde herkese açık. Gizliye aktarman önerilir.',
  'home.pending': 'Onay bekleyen',
  'home.viewOnly': 'Sadece izleme',
  'home.shieldTitle': 'Şeffaf bakiyen var',
  'home.shieldText':
    '{amount} ZEC herkesin görebildiği şeffaf adreste duruyor. Gizliye aktararak gelecekteki işlemlerini koruyabilirsin.',
  'home.shieldButton': 'Gizliye aktar',
  'home.shieldBelowThreshold':
    '{amount} ZEC herkesin görebildiği şeffaf adreste duruyor. Gizliye aktarmak için orada en az {min} ZEC olmalı (cüzdanın alt sınırı; ücret bu tutardan düşülür); biraz daha gelince bu ekranda Gizliye aktar düğmesi çıkar.',
  'home.outdatedBalance': 'Yeni Ironwood havuzu üzerinden sana gönderilen ödemeler henüz bu bakiyede yok.',
  'home.orchardNote':
    'Gizli bakiyenin {amount} ZEC’lik kısmı Orchard havuzunda ve her zamanki gibi harcanabilir. Ondan yapılan bir ödeme yeni gizli havuz Ironwood’a geçer ve geçen tutar zincirde görünür (ZIP 318 turnike kuralı). Para üstü Orchard’da kalır, bu yüzden ondan yapılan her yeni ödeme yeniden geçer. Celari henüz Ironwood’a gizli ve kademeli bir taşıma sunmuyor.',
  'home.saplingNote':
    'Gizli bakiyenin {amount} ZEC’lik kısmı eski Sapling havuzunda. Celari ondan bir ödeme yaptığında harcadığı her Sapling notunun değerinin tamamı Ironwood’a geçer ve zincirde görünür. Ironwood’un tek başına karşıladığı ödemeler ona dokunmaz. Zcash bu havuzu emekliye ayırıyor: NU8 güncellemesinden beri para buradan yalnızca çıkabiliyor ve havuzun tamamen durdurulması önerildi. Bu parayı bir an önce taşımanı öneririz: bakiyenin tümünü (Tümü) Al ekranındaki kendi adresine gönder.',
  'home.saplingNoteViewOnly':
    'Bu bakiyenin {amount} ZEC’lik kısmı eski Sapling havuzunda. Ironwood’a geçtiğinde değeri zincirde görünür. Zcash bu havuzu emekliye ayırıyor: NU8 güncellemesinden beri para buradan yalnızca çıkabiliyor ve havuzun tamamen durdurulması önerildi. Bu parayı, kurtarma cümlesinin olduğu cüzdandan bir an önce taşımanı öneririz.',
  'home.orchardNoteViewOnly':
    'Bu bakiyenin {amount} ZEC’lik kısmı Orchard havuzunda. Yeni gizli para artık Ironwood havuzuna gidiyor; Orchard’daki para Ironwood’a geçtiğinde geçen tutar zincirde görünür (ZIP 318 turnike kuralı).',
  'home.orchardMigrateNoticeViewOnly':
    'Bu cüzdan, Zcash’in kullanımdan kaldırdığı Orchard havuzundaki bir bakiyeyi izliyor. Onu yeni Ironwood havuzuna yalnızca kurtarma kelimelerini tutan bir cüzdan taşıyabilir.',
  'home.orchardMigrateNotice':
    'Gizli bakiyen, Zcash’in kullanımdan kaldırdığı Orchard havuzunda. Yeni Ironwood havuzuna taşımak için güncel bir Celari gerekiyor. Daha erken taşıman gerekiyorsa kurtarma kelimelerini Ironwood destekleyen bir cüzdana (örneğin Zodl 3.8 ve üzeri) yükle.',
  'home.recent': 'Son işlemler',
  'home.allTransactions': 'Tüm işlemler',
  'home.privacyTitle': 'Gizlilik ve bağlantı',
  'home.openSettings': 'Ayarları aç',
  'home.server': 'Sunucu',
  'home.autoLockValue': '{n} dk',
  'home.freshAddress': 'Al ekranındaki adres',
  'home.freshAddressValue': 'Her açışta yeni',
  'home.serverSees':
    'Sunucu IP adresini, şeffaf adreslerini ve gönderdiğin işlemleri görür. Gizli bakiyeni ve sana gizli ödeme yapanları göremez.',
  'home.serverSeesHistory':
    'Sunucu IP adresini, şeffaf adreslerini ve gönderdiğin işlemleri görür; Geçmiş için işlemlerin tamamı getirildiğinden hangi işlemlerin senin olduğunu da bilir. Gizli bakiyeni ve sana gizli ödeme yapanları göremez.',

  'receive.title': 'ZEC al',
  'receive.unified': 'Gizli adres (önerilen)',
  'receive.unifiedHelp':
    'Gönderen cüzdan destekliyorsa para doğrudan gizli bakiyene düşer. Bu adresi güvenle paylaşabilirsin; kimse bununla paranı harcayamaz.',
  'receive.unifiedTitle': 'Birleşik (unified) adres',
  'receive.safeToShare': 'Bu adresi güvenle paylaşabilirsin; kimse bununla paranı harcayamaz.',
  'receive.verifyHint': 'Yapıştırdığın adresin ilk ve son karakterlerinin buradakilerle aynı olduğunu kontrol et.',
  'receive.about': 'Bu adresler hakkında',
  'receive.transparent': 'Şeffaf adres',
  'receive.transparentHelp':
    'Sadece birleşik adresi desteklemeyen borsalar için. Bu adrese gelen para herkese açıktır. Ödeme bir bloğa girince, genelde birkaç dakika içinde Bakiye’de görünür; oradan gizliye aktar (en az {min} ZEC).',
  'receive.showTransparent': 'Şeffaf adresi göster',
  'receive.showUnified': 'Gizli adrese dön',
  'receive.noTransparent': 'Bu anahtarın şeffaf adresi yok.',
  'receive.preparing': 'Yeni bir adres hazırlanıyor…',
  'receive.notReady': 'Celari henüz gizli bir adres hazırlayamadı. Cüzdan büyük olasılıkla eşitleniyor; biraz sonra tekrar dene.',
  'receive.retry': 'Tekrar dene',
  'receive.freshNote':
    'Gizliliğin için Celari bu ekranı her açtığında yeni bir adres gösterir. Önceki adreslerin de çalışmaya devam eder.',
  'receive.previousNote':
    'Bu adres daha önce gösterildi ve çalışmaya devam ediyor. Celari yeni bir adresi gösterebildiğinde gösterir; genelde bu ekranı bir sonraki açışında.',
  'receive.outdatedWarn':
    'Güncel cüzdanlardan bu adrese gönderilen ödemeler yeni Ironwood havuzuna düşer; Celari’nin bu sürümü onları henüz göremez. Para kaybolmaz, güncellemeden sonra görünür. Gönderenden tekrar ödeme isteme.',

  'send.title': 'ZEC gönder',
  'send.to': 'Alıcı adresi',
  'send.toPlaceholder': 'u1…, t1… veya zcash: bağlantısı',
  'send.amount': 'Tutar (ZEC)',
  'send.max': 'Tümü',
  'send.available': 'Gönderilebilir gizli bakiye: {amount} ZEC',
  'send.fee':
    'Ağ ücreti en az {amount} ZEC. ZIP 317 adım başına 0,00001 ZEC alır: ödemenin kullandığı her gizli havuz, orada harcanan ve oluşturulan notlardan hangisi çoksa o kadar adım sayılır, en az iki; her şeffaf çıktı da bir adımdır. Ödenen ücret Geçmiş’te görünür.',
  'send.atLeast': 'en az {amount} ZEC',
  'send.review': 'Gözden geçir',
  'send.confirmTitle': 'Gönderimi onayla',
  'send.confirmTo': 'Alıcı',
  'send.confirmAmount': 'Tutar',
  'send.confirmFee': 'Ağ ücreti',
  'send.confirmPassword': 'Onaylamak için şifreni gir',
  'send.sendNow': 'Gönder',
  'send.stage.building': 'İşlem hazırlanıyor…',
  'send.stage.signing': 'İmzalanıyor…',
  'send.stage.proving': 'Sıfır bilgi kanıtı üretiliyor (10–60 sn)…',
  'send.stage.broadcasting': 'Ağa gönderiliyor…',
  'send.doNotClose': 'İşlem bitene kadar bu sekmeyi kapatma.',
  'send.waitForSync': 'Cüzdan hâlâ eşitleniyor ({blocks} blok kaldı). Güncel olunca devam edebilirsin.',
  'send.waitForSyncOne': 'Cüzdan hâlâ eşitleniyor (1 blok kaldı). Güncel olunca devam edebilirsin.',
  'send.waitForConnect': 'Cüzdan hâlâ ağa bağlanıyor. Güncel olunca devam edebilirsin.',
  'send.waitForRetry':
    'Cüzdan {blocks} blok geride ve eşitleme bağlantı sorunu yüzünden durdu; yeniden denenecek. Güncel olunca devam edebilirsin.',
  'send.success': 'İşlem birkaç dakika içinde onaylanır.',
  'send.another': 'Yeni gönderim',
  'send.err.address.empty': 'Alıcı adresini gir.',
  'send.err.address.invalid': 'Bu geçerli bir Zcash adresi değil. Bir harf hatası olabilir.',
  'send.err.address.testnet': 'Bu bir test ağı adresi. Celari ana ağda çalışır.',
  'send.err.address.texUnsupported':
    'Celari henüz TEX adreslerine ödeme yapamıyor: böyle bir ödeme birbirine bağlı iki işlem gerektirir ve Celari’nin motoru bunları kuramıyor. Hiçbir şey gönderilmez; borsadan bir t1 ya da birleşik adres iste.',
  'send.err.address.saplingClosed':
    'Bu adres yalnızca eski Sapling havuzuna para alır. NU8 ağ güncellemesinden (Aralık 2026) beri bu havuza yeni para giremiyor. Alıcıdan daha yeni bir birleşik adres (u1…) iste.',
  'send.err.address.pqUnsupported':
    'Bu adreste yalnızca kuantum sonrası (post-quantum) bir alıcı var; Celari henüz buna ödeme yapamıyor. Alıcıdan Orchard alıcısı olan bir birleşik adres iste.',
  'send.err.amount.empty': 'Tutarı gir.',
  'send.err.amount.invalid': 'Geçersiz tutar.',
  'send.err.amount.tooManyDecimals': 'En fazla 8 ondalık basamak girebilirsin.',
  'send.err.amount.zero': 'Tutar sıfırdan büyük olmalı.',
  'send.err.amount.insufficient': 'Gizli bakiyen bu tutarı ve ücreti karşılamıyor.',
  'send.transparentWarn': 'Şeffaf bir adrese gönderiyorsun: tutar ve alıcı zincirde herkese açık görünecek.',
  'send.viewOnly': 'Sadece izleme modundasın; bu cüzdandan para gönderilemez.',
  'send.disabledOutdated': 'Celari güncel Zcash ağı için güncellenene kadar gönderme kapalı.',
  'send.nothingSent': 'Hiçbir şey gönderilmedi.',
  'send.failed': 'Gönderim başarısız.',
  'send.uriFilled': 'Tutar ödeme bağlantısından dolduruldu.',
  'send.sentTitle': '{amount} ZEC gönderildi',
  'send.stageDone': 'tamamlandı',
  'send.failedRetry': 'Hiçbir şey gönderilmedi. Tekrar deneyebilirsin.',
  'send.refused.funds':
    'Hiçbir şey gönderilmedi: harcanabilir bakiye bu ödemeyi karşılamıyor. Gereken (ağ ücreti dahil) {required} ZEC, harcanabilir {available} ZEC.',
  'send.refused.tooLarge':
    'Hiçbir şey gönderilmedi: bakiyen çok sayıda küçük ödemeden oluşuyor ve bu tutar için tek işleme sığmayacak kadar çoğu gerekiyor. Aynı tutarı yeniden denemek işe yaramaz; daha küçük bir tutar gönder.',
  'send.refused.addressExpired':
    'Hiçbir şey gönderilmedi: bu adresin süresi dolmuş ya da bu ödeme için çok yakında doluyor. Alıcıdan yeni bir adres iste.',
  'send.refused.upgrade':
    'Hiçbir şey gönderilmedi. Bir ağ yükseltmesi sırasında gönderim yaklaşık {minutes} dakika duraklar: {upgrade} {height} numaralı blokta, {blocks} blok sonra etkinleşiyor. Etkinleşince tekrar dene.',
  'send.refused.upgradeNext':
    'Hiçbir şey gönderilmedi. Bir ağ yükseltmesi sırasında gönderim yaklaşık {minutes} dakika duraklar: {upgrade} bir sonraki blokta ({height}) etkinleşiyor. Birkaç dakika sonra tekrar dene.',
  'send.refused.upgradeSoon':
    'Hiçbir şey gönderilmedi. Bir ağ yükseltmesi sırasında gönderim yaklaşık {minutes} dakika duraklar. Birkaç dakika sonra tekrar dene.',
  'send.refused.theUpgrade': 'yükseltme',
  'send.refused.wrongBranch':
    'Hiçbir şey gönderilmedi: işlem hazırlanırken bir ağ yükseltmesi etkinleşti, bu yüzden bu işlem hiçbir bloğa giremezdi. Tekrar dene; yeni kurallarla yeni bir işlem oluşturulur.',
  'send.refused.expired':
    'Hiçbir şey gönderilmedi: işlemin süresi bir bloğa giremeden dolacaktı. Tekrar dene; yeni bir işlem oluşturulur.',
  // Denetim 2026-11-14, M2: tek blok; saatin ilerisindeki sunucu için başlık da burada.
  'send.refused.walletTipAhead':
    'Hiçbir şey gönderilmedi: bu cüzdan, sunucuda bulunmayan blokları eşitlemiş; şimdi hazırlanan bir ödemenin süresinin zamanında dolacağına güvenilemez. Ayarlar’dan güvendiğin başka bir sunucu seç; durum sürerse cüzdanı onar.',
  'send.refused.tipAboveClock':
    'Hiçbir şey gönderilmedi: sunucunun bildirdiği zincir, bu cihazın tarih ve saatinin izin verdiğinden ileride. Cihazının saatini kontrol et (tarih, saat ve saat dilimi). Saat doğruysa sunucu henüz var olmayan bloklar bildiriyor: Ayarlar’dan güvendiğin başka bir sunucu seç.',
  'send.refused.tipTimeImplausible':
    'Hiçbir şey gönderilmedi: bu cüzdanın eşitlediği en yeni bloklar bu cihazın tarih ve saatiyle uyuşmuyor. Cihazının saatini kontrol et (tarih, saat ve saat dilimi) ya da Ayarlar’dan güvendiğin başka bir sunucu seç; sonra tekrar dene.',
  'send.refused.expiryTooFar':
    'Hiçbir şey gönderilmedi: işlem, ağın ilerisindeki bir zincire göre hazırlanmıştı; bu yüzden olması gerekenden çok daha uzun süre geçerli kalacaktı. Tekrar dene; yeni bir işlem oluşturulur.',
  'send.refused.serverNotAnswering':
    'Hiçbir şey gönderilmedi: sunucu, işlem gönderilmeden hemen önce yanıt vermeyi bıraktı. Tekrar dene; yine olursa Ayarlar’dan güvendiğin başka bir sunucu seç.',
  // Denetim 2026-11-14, M2, çakışma kuralı (patches/webzjs/0008).
  'send.refused.earlierSendUnresolved':
    'Hiçbir şey gönderilmedi: onaylanmamış önceki bir ödeme hâlâ gerçekleşebilir. İkisinden yalnızca birinin gerçekleşebilmesi için bu ödemenin aynı paranın bir kısmını kullanması gerekiyor ve şu an kullanamıyor: o para önceki ödemenin süresinin dolmasını ya da son ödemenin onaylanmasını bekliyor olabilir ya da bu tutar için yetersiz kalabilir. Birkaç dakika sonra ya da daha küçük bir tutarla tekrar dene. Böyle devam ederse Ayarlar’dan güvendiğin başka bir sunucu seç.',
  'send.refused.earlierSendBlocked':
    'Hiçbir şey gönderilmedi: onaylanmamış önceki bir ödeme hâlâ gerçekleşebilir ve bunu önlemek için o ödemenin parasından hiçbiri kullanılamıyor (başka bir yerde harcanmış). Ağın, o ödemenin gerçekleşebileceği noktayı kesin olarak geçtiği ana kadar bu cüzdan hiçbir şey göndermez; böylece iki kez ödeme yapamazsın. Bu cihazın saatine göre bu yaklaşık {when} (tahmini); daha erken de olabilir. Paran güvende. Bir yanlışlık varsa Ayarlar’dan güvendiğin başka bir sunucu seç.',
  // Onay adımında aynı adrese yapılmış önceki ödemeler (lib/earlierPayments.ts): M2'nin çakışma
  // kuralının kapsayamadığı, süresi dolmuş görünüp sunucunun sonradan madenlendi dediği ödeme.
  'send.refused.earlierPaymentsChanged':
    'Hiçbir şey gönderilmedi: sen onaylarken bu adrese yapılmış önceki bir ödemenin durumu değişti. Şimdi gösterilene bak, sonra yeniden onayla.',
  'send.earlier.title': 'Bu adrese daha önce gönderdin',
  'send.earlier.check': 'Bunun aynı ödemenin tekrarı olmadığından emin ol.',
  'send.earlier.changed':
    'Sen onaylarken bu adrese yapılmış önceki bir ödemenin durumu değişti. Hiçbir şey gönderilmedi. Şimdi gösterilene bak, sonra şifrenle yeniden onayla.',
  // Denetim düzeltmelerinin incelemesi (tek blok): zincirin ucuna kadar taramamış cüzdan ve
  // sunucunun hiçbir zincirde bulunmayan veri gönderdiği eşitleme (asla onarım gerekçesi değil).
  'send.refused.stillSyncing':
    'Hiçbir şey gönderilmedi: bu cüzdan en yeni bloğa kadar eşitlemeyi henüz bitirmedi; ödeme ancak bittikten sonra hazırlanabilir. Eşitleme bitene kadar bekle, sonra tekrar dene. Eşitleme bitmiyorsa sunucu, bildirdiği blokları vermiyor olabilir: Ayarlar’dan güvendiğin başka bir sunucu seç.',
  'sync.serverDataRefused':
    'Sunucu, geçerli hiçbir Zcash zincirinde bulunmayan veri gönderdi. Celari bunu reddetti ve kaydetmedi; paran güvende. Bu sunucuyla eşitleme sürdürülemez: Ayarlar’dan güvendiğin başka bir sunucu seç.',
  'network.serverAhead':
    'Celari’nin kullandığı sunucu, bu cihazın tarih ve saatine göre henüz var olamayacak bloklar bildiriyor. Ya bu cihazın saati geride (cihazının saatini kontrol et: tarih, saat ve saat dilimi) ya da sunucu gerçek zinciri bildirmiyor (Ayarlar’dan güvendiğin başka bir sunucu seç). Celari saatin izin verdiğinden ötesini eşitlemez; o zamana kadar gönderme ve gizliye aktarma kapalı kalır. Hiçbir şey kaybolmaz.',
  'send.unsaved':
    'Bu tarayıcı, bu işlemden sonra cüzdanı kaydedemedi. İşlem yine de gönderilmiş olabilir: yeniden ödeme yapma. Bu sayfayı açık tut; Celari bir sonraki eşitlemede yeniden dener. Kayıt başarılı olana kadar sayfa yenilenirse işlem, Geçmiş’te ancak madenlendiğinde görünür.',
  'send.maybeSent':
    'İşlem cüzdana kaydedildi ve yine de ağa ulaşmış olabilir. Celari onu madenlenene kadar birkaç dakikada bir yeniden gönderir; bu yüzden yeniden ödeme yapma. Hiç madenlenmezse, süresi dolduğunda para yeniden harcanabilir olur (Orchard’dan yapılan bazı ödemelerde ancak haftalar sonra).',
  'send.sendFit': 'Bunun yerine {amount} ZEC gönder',
  'send.fitNote': 'Bu, harcanabilir bakiyeden bu ödemenin gerektirdiği ücretin düşülmüş hâli. Onu yeniden gözden geçirip onaylarsın.',
  'send.shieldFirst':
    '{amount} ZEC şeffaf bakiyen de var. Yalnızca gizli bakiye gönderilebilir; göndermek için önce gizliye aktar.',
  'send.err.amount.insufficientShieldFirst':
    'Gizli bakiyen bu tutarı ve ücreti karşılamıyor. Önce şeffaf bakiyeni gizliye aktar, sonra gönder.',
  'send.err.link.multi': 'Çok alıcılı ödeme bağlantıları desteklenmiyor.',
  'send.err.link.req':
    'Bu ödeme bağlantısı Celari’nin henüz desteklemediği bir özellik kullanıyor; bu yüzden ödenemez. Alıcıdan yalnızca adresini iste.',
  'send.err.link.memo':
    'Bu bağlantı bir not (memo) istiyor ama adresi not alamaz; not yalnızca gizli adreslere gider. Alıcıdan gizli bir adres iste.',
  'send.err.link.invalid':
    'Bu ödeme bağlantısı geçersiz. Celari ne istendiğini tahmin edip ödeme yapmaz; alıcıdan yeni bir bağlantı iste.',
  'send.memo': 'Not (isteğe bağlı)',
  'send.memoHelp': 'Şifreli; yalnızca sen ve alıcı okuyabilir.',
  'send.memoCount': '{used} / {max} bayt',
  'send.memoFromLink': 'Not ödeme bağlantısından dolduruldu.',
  'send.memoUnavailable': 'Bu adres not alamaz: not (memo) yalnızca gizli adreslere giden ödemelerle gider.',
  'send.confirmMemo': 'Not',
  'send.err.memo.tooLong':
    'Not çok uzun: en fazla 512 bayt olabilir. ç, ğ, ş gibi harfler 2, emojiler 4 bayt yer kaplar.',
  'send.err.memo.nul': 'Notta görünmeyen bir NUL karakteri var (genelde yapıştırınca gelir). Notu yeniden yaz.',
  'send.kind.unifiedShielded': 'Birleşik · gizli',
  'send.kind.unifiedPublic': 'Birleşik · herkese açık',
  'send.kind.unifiedPartial': 'Birleşik · kısmen gizli',
  'send.kind.unified': 'Birleşik adres',
  'send.kind.sapling': 'Sapling · yeni ödemeye kapalı',
  'send.kind.transparent': 'Şeffaf · herkese açık',
  'send.kind.tex': 'TEX · herkese açık',
  'send.previewTitle': 'Ödeme özeti',
  'send.total': 'Toplam',
  'send.outcome.shielded': 'Gizli ödeme: alıcı ve not zincirde gizli kalır.',
  'send.outcome.partial':
    'Kısmen gizli ödeme: alıcı ve not gizli kalır, ama havuzlar arasında geçen tutar zincirde görülebilir.',
  'send.outcome.unpayable': 'Celari bu adrese ödeme yapamaz.',
  'send.outcome.fromOrchard':
    'Kısmen gizli ödeme: alıcı ve not gizli kalır, ama ödeme Orchard’daki paranla yapılır ve Orchard’dan Ironwood’a geçen tutar zincirde görünür (ZIP 318 turnike kuralı).',
  'send.outcome.fromSapling':
    'Kısmen gizli ödeme: alıcı ve not gizli kalır, ama ödeme eski Sapling havuzundaki notları harcar ve yalnızca bu tutar değil, o notların Ironwood’a geçen değerinin tamamı zincirde görünür.',
  'send.outcome.public': 'Herkese açık ödeme: tutar ve alıcı zincirde görünecek.',
  'send.outcome.none': 'Alıcı adresi okunabildiğinde ödemenin ne kadar gizli olacağı burada görünür.',
  'send.outcome.unknown': 'Celari bu adresten ödemenin ne kadar gizli olacağını anlayamıyor.',
  'send.previewNote': 'Gözden geçirince ödemeyi bir kez daha görürsün; orada şifrenle onaylarsın.',
  'send.confirmNote': 'Şifrenle onaylayana kadar hiçbir şey gönderilmez.',
  'send.privacy': 'Gizlilik',
  'send.privacy.shielded': 'Gizli',
  'send.privacy.partial': 'Kısmen gizli',
  'send.privacy.public': 'Herkese açık',
  'send.showAddress': 'Adresin tamamını göster',
  'send.hideAddress': 'Adresin tamamını gizle',

  'shield.title': 'Gizliye aktar',
  'shield.intro':
    'Şeffaf bakiyenin tamamı, {amount} ZEC, gizli bakiyene, Ironwood havuzuna aktarılacak. Ağ ücreti bu tutardan düşülür. Tutar ve şeffaf adresin zincirde görünür. Şeffaf paran birden fazla adresteyse (örneğin başka bir cüzdanın kelimelerini geri yükledikten sonra), hepsi tek işlemde aktarılır ve bu, o adreslerin aynı cüzdana ait olduğunu herkese gösterir.',
  'shield.introOrchard':
    'Şeffaf bakiyenin tamamı, {amount} ZEC, gizli Orchard bakiyene aktarılacak. Ağ ücreti bu tutardan düşülür. Tutar ve şeffaf adresin zincirde görünür. Şeffaf paran birden fazla adresteyse (örneğin başka bir cüzdanın kelimelerini geri yükledikten sonra), hepsi tek işlemde aktarılır ve bu, o adreslerin aynı cüzdana ait olduğunu herkese gösterir.',
  'shield.confirm': 'Aktar',
  'shield.success': 'Onaylanınca gizli bakiyende görünecek.',
  'shield.sentTitle': '{amount} ZEC gizliye aktarılıyor',
  'shield.disabledOutdated': 'Celari güncel Zcash ağı için güncellenene kadar gizliye aktarma kapalı.',
  'shield.amount': 'Aktarılacak tutar',
  'shield.from': 'Kaynak',
  'shield.to': 'Hedef',
  'shield.fromValue': 'Şeffaf bakiye',
  'shield.toIronwood': 'Gizli bakiye · Ironwood',
  'shield.toOrchard': 'Gizli bakiye · Orchard',
  'shield.fee': 'Tahmini ücret, bu tutardan düşülür',
  'shield.confirmNote': 'Şifrenle onaylayana kadar hiçbir şey aktarılmaz.',

  'history.title': 'İşlem geçmişi',
  'history.empty': 'Henüz işlem yok.',
  'history.type.received': 'Alındı',
  'history.type.sent': 'Gönderildi',
  'history.type.shielded': 'Gizliye aktarıldı',
  'history.status.confirmed': 'Onaylandı',
  'history.status.pending': 'Bekliyor',
  'history.status.expired': 'Süresi doldu',
  'history.fee': 'Ücret {amount} ZEC',
  'history.copyTxid': 'İşlem kimliğini kopyala',
  'history.privacyLabel': 'Gizlilik',
  'history.privacy.shielded': 'Gizli',
  'history.privacy.shielding': 'Gizliye aktarıldı · tutar herkese açık',
  'history.privacy.partial': 'Kısmen gizli',
  'history.privacy.transparent': 'Şeffaf · herkese açık',
  'history.privacyNote':
    'Etiketler yalnızca bu cüzdanın kendi çıktılarına bakar (aldığı, gönderdiği ya da para üstü olarak geri aldığı tutarlar), işlemin geri kalanına bakmaz. Şeffaf girdiler, bu cüzdanınkiler de dahil, her zaman herkese açıktır.',
  'history.emptyHelp': 'Gönderdiğin ve aldığın ödemeler burada görünür.',
  'history.col.transaction': 'İşlem',
  'history.col.date': 'Tarih',
  'history.col.privacy': 'Gizlilik',
  'history.col.amount': 'Tutar',
  'history.txid': 'İşlem kimliği',
  'history.undated': 'Blokta değil',

  'settings.title': 'Ayarlar',
  'settings.sections': 'Bu sayfada',
  'settings.general': 'Genel',
  'settings.language': 'Dil',
  'settings.server': 'Sunucu (lightwalletd gRPC-web proxy)',
  'settings.serverHelp':
    'Sunucu IP adresini, şeffaf adreslerini (her eşitlemede sorulur) ve gönderdiğin işlemleri görebilir. Gizlilik altındaki “Geçmiş için işlemlerin tamamını getir” kapalı değilse Celari kendi işlemlerinin tamamını da ondan ister (notlar için, geri yüklemeden sonra ücret ve alıcılar için); bu yüzden sunucu hangi işlemlerin senin olduğunu anlayabilir. Her iki durumda da gönderdiğin her ödemeyi onaylanana kadar ona sorar. Gizli bakiyeni ve sana gizli ödeme yapanları göremez. Kendi sunucunu da çalıştırabilirsin. Sunucu ayrıca Celari’nin hangi blokları gördüğüne de karar verir: dürüst olmayan bir sunucu hiç olmamış ödemeleri gösterebilir, gerçek ödemeleri gizleyebilir ya da gönderdiklerini iletmeyebilir. Yalnızca güvendiğin bir sunucu kullan ve büyük bir gelen ödemeye güvenmeden önce onu başka bir sunucuda ya da bir blok gezgininde kontrol et.',
  'settings.serverTrust':
    'Celari bu sunucunun zincir hakkında söylediklerine inanır: dürüst olmayan bir sunucu hiç olmamış ödemeleri gösterebilir, gerçek ödemeleri gizleyebilir ya da gönderdiklerini iletmeyebilir. Yalnızca güveniyorsan kaydet ve büyük bir gelen ödemeye güvenmeden önce onu başka bir sunucuda ya da bir blok gezgininde kontrol et.',
  'settings.serverShort': 'Sunucu',
  'settings.serverPending':
    'Sunucu başka bir sekmede {next} olarak değiştirildi. Celari yeniden yüklenene kadar bu sekme {current} üzerinden eşitlemeyi sürdürür; yeniden yüklemek cüzdanı kilitler.',
  'settings.serverSave': 'Kaydet ve yeniden başlat',
  'settings.serverConfirmSave': 'Bu sunucuya güveniyorum, kaydet ve yeniden başlat',
  'settings.serverReset': 'Varsayılana dön',
  'settings.serverInvalid': 'https:// ile başlayan, kullanıcı adı, “?” ve “#” içermeyen geçerli bir adres gir.',
  'settings.privacy': 'Gizlilik',
  'settings.historyEnhancement': 'Geçmiş için işlemlerin tamamını getir',
  'settings.historyEnhancementHelp':
    'Açıkken Celari kendi işlemlerinin her birini sunucudan tam olarak ister: notları için ve geri yüklemeden sonra geçmiş ödemelerin alıcıları ve ücretleri için. Sunucu böylece hangi işlemlerin senin olduğunu öğrenir. Kapalıyken bunu bu yoldan öğrenmez, ama Geçmiş’te notlar görünmez ve geri yüklemeden sonra geçmiş ödemeler yalnızca net tutarlarıyla görünür; yeniden açınca eksikler getirilir. Her iki durumda da Celari gönderdiğin bir ödemeyi onaylanana kadar sunucuya sorar, en fazla 5 dakikada bir.',
  'settings.autoLock': 'Otomatik kilit',
  'settings.autoLockHelp':
    'Celari bu süre boyunca hiçbir işlem yapılmazsa kilitlenir. Sekme 1 dakika arka planda kalınca da kilitlenir.',
  'settings.minutesShort': '{n} dakika',
  'settings.security': 'Güvenlik',
  'settings.viewingKey': 'Görüntüleme anahtarı',
  'settings.showViewingKey': 'Görüntüleme anahtarını göster',
  'settings.viewingKeyHelp':
    'Bu anahtara sahip olan herkes geçmiş ve gelecekteki tüm işlemlerini ve notlarını görebilir ama harcama yapamaz. Geri alınamaz; yalnızca tamamen güvendiğin biriyle paylaş.',
  'settings.clipboardClear':
    'Celari panoyu kopyalamadan 60 saniye sonra temizlemeye çalışır. Tarayıcılar buna yalnızca bu sekme öndeyken izin verir; bu yüzden temizlik sekmeye döndüğünde olabilir, sekmeyi önce kapatırsan hiç olmaz. Bu arada başka bir uygulamada kopyaladığın bir şey de temizlenebilir.',
  'settings.clipboardCleared': 'Pano temizlendi.',
  'settings.seed': 'Kurtarma kelimeleri',
  'settings.seedHelp': 'Bu cüzdanı geri yükleyen kelimeler. Onlara sahip olan herkes paranı harcayabilir.',
  'settings.showSeed': 'Kurtarma kelimelerini göster',
  'settings.reveal': 'Göster',
  'settings.danger': 'Tehlikeli bölge',
  'settings.wipe': 'Cüzdanı bu tarayıcıdan sil',
  'settings.wipeHelp': 'Kurtarma kelimelerin yanında değilse paran kalıcı olarak kaybolur.',
  'settings.wipeHelpView':
    'Görüntüleme anahtarın yanında değilse bu cüzdanı yeniden ekleyemezsin. Harcama yetkisi olmadığı için para kaybı olmaz.',
  'settings.wipeServer':
    'Sunucu da varsayılana, {host} adresine döner: bu tarayıcıya sonra eklenen cüzdan, Ayarlar’dan başka bir sunucu seçene kadar ona bağlanır.',
  'settings.wipeConfirm': 'Onaylamak için {word} yaz',
  'settings.wipeWord': 'SİL',
  'settings.wipeChanged':
    'Hiçbir şey silinmedi: bu sayfa açıldığından beri başka bir sekmede bu tarayıcıdaki cüzdan değişti. Şu an kayıtlı cüzdanı görmek için sayfayı yenile.',
  'settings.about': 'Hakkında',
  'settings.aboutText':
    'Celari açık kaynaktır (MIT / Apache-2.0) ve ChainSafe’in WebZjs kütüphanesi üzerine kuruludur. Token yok, puan yok, airdrop vaadi yok.',
  'settings.source': 'Kaynak kod',
  'settings.licenses': 'Üçüncü taraf lisansları (cüzdan motoru)',
  'settings.fontLicenses': 'Yazı tipi lisansları',
  'settings.version': 'Sürüm {v}',
};
