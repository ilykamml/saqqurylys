// Fixed fictional cards and AI-generated photos. No collection or image-review verdict is implied.
export interface DemoPhoto { imageUrl: string; width: number; height: number; sha256: string; bytes: number; caption: string; synthetic: true; dataset: 'demo' }
export interface DemoAssetSet {
  projectId: string; complexId: number; name: string; address: string; point: [number, number];
  synthetic: true; dataset: 'demo'; photos: DemoPhoto[];
}
export const DEMO_IMAGE_NOTICE = 'Демонстрационный набор. Названия ЖК, компании и адреса вымышлены. Точки в Оскемене расставлены условно, это не проверенные места строительства. Изображения созданы ИИ и не подтверждают существование, состояние или готовность реальных объектов. Это не результат автономного сбора.';
export const DEMO_ASSET_SETS: DemoAssetSet[] = [
  {"projectId": "demo-samal", "complexId": 1, "name": "Алтайские террасы", "address": "Оскемен, улица Кедровая, 12 (вымышленный адрес)", "point": [82.615, 49.956], "synthetic": true, "dataset": "demo", photos: [
    {"imageUrl": "/demo-assets/zhk-01/photos/01-exterior.jpg", "width": 1280, "height": 960, "sha256": "5883eabc4d0a198770e14e55282a3782a6729cab16d64f5f4b481db27d2c9b65", "bytes": 478548, "caption": "Алтайские террасы. Внешний вид. Вымышленный объект, изображение создано ИИ.", "synthetic": true, "dataset": "demo"},
    {"imageUrl": "/demo-assets/zhk-01/photos/02-lobby.jpg", "width": 1280, "height": 960, "sha256": "5268cc6639bf457c54bbd90744f940e3fd57aa2f0e2478801bc59abeb0de73c4", "bytes": 367070, "caption": "Алтайские террасы. Входная группа. Вымышленный объект, изображение создано ИИ.", "synthetic": true, "dataset": "demo"},
    {"imageUrl": "/demo-assets/zhk-01/photos/03-playground.jpg", "width": 1280, "height": 960, "sha256": "81a90e1032eacea9eaaf5e98c36a7029a9b26112b2d8c2b20b6bdab5b9199ac8", "bytes": 496488, "caption": "Алтайские террасы. Детская площадка. Вымышленный объект, изображение создано ИИ.", "synthetic": true, "dataset": "demo"},
  ] },
  {"projectId": "demo-orman", "complexId": 2, "name": "Ульбинский сад", "address": "Оскемен, улица Садовая роща, 8 (вымышленный адрес)", "point": [82.637, 49.974], "synthetic": true, "dataset": "demo", photos: [
    {"imageUrl": "/demo-assets/zhk-02/photos/01-exterior.jpg", "width": 1280, "height": 960, "sha256": "a026f1b6dd84e8db71469aa9552f7854beeefc4a5abcfac82b7f021387409a32", "bytes": 459698, "caption": "Ульбинский сад. Внешний вид. Вымышленный объект, изображение создано ИИ.", "synthetic": true, "dataset": "demo"},
    {"imageUrl": "/demo-assets/zhk-02/photos/02-lobby.jpg", "width": 1280, "height": 960, "sha256": "0cbf80146c8ec1e1a44b7dcfaa41a548a1b2b83290bfc105345375303b0f0726", "bytes": 344639, "caption": "Ульбинский сад. Входная группа. Вымышленный объект, изображение создано ИИ.", "synthetic": true, "dataset": "demo"},
    {"imageUrl": "/demo-assets/zhk-02/photos/03-playground.jpg", "width": 1280, "height": 960, "sha256": "b72baba8ba4f396ac7a44b86c9792ee7af9a86ae3197ae6b3aa45508acc2d34f", "bytes": 439481, "caption": "Ульбинский сад. Детская площадка. Вымышленный объект, изображение создано ИИ.", "synthetic": true, "dataset": "demo"},
    {"imageUrl": "/demo-assets/zhk-02/photos/04-aerial.jpg", "width": 1280, "height": 960, "sha256": "a766a0e77b5f02642f1f39f8518f23dc95fcc9e293981e1da52e3af5c28ba09c", "bytes": 557505, "caption": "Ульбинский сад. Вид сверху. Вымышленный объект, изображение создано ИИ.", "synthetic": true, "dataset": "demo"},
  ] },
  {"projectId": "demo-burkit", "complexId": 3, "name": "Иртыс Парк", "address": "Оскемен, набережная Тихая, 24 (вымышленный адрес)", "point": [82.628, 49.948], "synthetic": true, "dataset": "demo", photos: [
    {"imageUrl": "/demo-assets/zhk-03/photos/01-exterior.jpg", "width": 1280, "height": 960, "sha256": "efc6bf73103b59bcf63470918a7cdb5609f8645920cc5c7e3831d4ea51ef619f", "bytes": 394253, "caption": "Иртыс Парк. Внешний вид. Вымышленный объект, изображение создано ИИ.", "synthetic": true, "dataset": "demo"},
    {"imageUrl": "/demo-assets/zhk-03/photos/02-aerial.jpg", "width": 1280, "height": 960, "sha256": "ae4dd4e5b07f61c5e739dd3602e4704c06ff0dec3065b940256786a8027e7582", "bytes": 581492, "caption": "Иртыс Парк. Вид сверху. Вымышленный объект, изображение создано ИИ.", "synthetic": true, "dataset": "demo"},
  ] },
  {"projectId": "demo-arly", "complexId": 4, "name": "Солнечный берег", "address": "Оскемен, улица Рассветная, 16 (вымышленный адрес)", "point": [82.642, 49.961], "synthetic": true, "dataset": "demo", photos: [
    {"imageUrl": "/demo-assets/zhk-04/photos/01-exterior.jpg", "width": 1280, "height": 960, "sha256": "54698342ac20176559b26d00f95ecff7b4af57a3c0837c4931080c4632f10bce", "bytes": 381939, "caption": "Солнечный берег. Внешний вид. Вымышленный объект, изображение создано ИИ.", "synthetic": true, "dataset": "demo"},
    {"imageUrl": "/demo-assets/zhk-04/photos/02-lobby.jpg", "width": 1280, "height": 960, "sha256": "d056af3ab43fb9ae2618c77bb3df40658f24a81d816e1777e314c3675bc57cd7", "bytes": 353535, "caption": "Солнечный берег. Входная группа. Вымышленный объект, изображение создано ИИ.", "synthetic": true, "dataset": "demo"},
    {"imageUrl": "/demo-assets/zhk-04/photos/03-playground.jpg", "width": 1280, "height": 960, "sha256": "9bf2feff45cba4148ed2c648bbc1e9b92bd36855c6e1967ffeac6242898bcbd9", "bytes": 461653, "caption": "Солнечный берег. Детская площадка. Вымышленный объект, изображение создано ИИ.", "synthetic": true, "dataset": "demo"},
    {"imageUrl": "/demo-assets/zhk-04/photos/04-aerial.jpg", "width": 1280, "height": 960, "sha256": "de55c1c6e07c0a678701062c2355d9cf761f0234a7fa91fa192176260c4c7b20", "bytes": 557180, "caption": "Солнечный берег. Вид сверху. Вымышленный объект, изображение создано ИИ.", "synthetic": true, "dataset": "demo"},
    {"imageUrl": "/demo-assets/zhk-04/photos/05-courtyard.jpg", "width": 1280, "height": 960, "sha256": "b7c6f40abad5a7e9c9e96dfc07d61d8619888bd1e3d5f923eef8c05d36d405f8", "bytes": 470309, "caption": "Солнечный берег. Двор. Вымышленный объект, изображение создано ИИ.", "synthetic": true, "dataset": "demo"},
  ] },
  {"projectId": "demo-bastau", "complexId": 5, "name": "Кедровый квартал", "address": "Оскемен, улица Горная аллея, 5 (вымышленный адрес)", "point": [82.602, 49.941], "synthetic": true, "dataset": "demo", photos: [
    {"imageUrl": "/demo-assets/zhk-05/photos/01-exterior.jpg", "width": 1280, "height": 960, "sha256": "e2dafb5558d3c8f10afb2658e8b6bfc89423ad2c2d5b5e770a4a1e76cb6804f9", "bytes": 462925, "caption": "Кедровый квартал. Внешний вид. Вымышленный объект, изображение создано ИИ.", "synthetic": true, "dataset": "demo"},
    {"imageUrl": "/demo-assets/zhk-05/photos/02-lobby.jpg", "width": 1280, "height": 960, "sha256": "c34510580d58ded995043af79cb6dde361834be8da478fd98abce195cb6f4fd5", "bytes": 334096, "caption": "Кедровый квартал. Входная группа. Вымышленный объект, изображение создано ИИ.", "synthetic": true, "dataset": "demo"},
    {"imageUrl": "/demo-assets/zhk-05/photos/03-playground.jpg", "width": 1280, "height": 960, "sha256": "f81e2d8a038039c294fdac3b033ff66925d6a35a422ea995cf2c8e9a304d610c", "bytes": 502557, "caption": "Кедровый квартал. Детская площадка. Вымышленный объект, изображение создано ИИ.", "synthetic": true, "dataset": "demo"},
  ] },
  {"projectId": "demo-koktem", "complexId": 6, "name": "Таулы мекен", "address": "Оскемен, улица Весенняя долина, 19 (вымышленный адрес)", "point": [82.655, 49.936], "synthetic": true, "dataset": "demo", photos: [
    {"imageUrl": "/demo-assets/zhk-06/photos/01-exterior.jpg", "width": 1280, "height": 960, "sha256": "fe47e1094948c7dd72de94b137e588b42689f45bc53e541e10e45e74ee140fc5", "bytes": 452522, "caption": "Таулы мекен. Внешний вид. Вымышленный объект, изображение создано ИИ.", "synthetic": true, "dataset": "demo"},
    {"imageUrl": "/demo-assets/zhk-06/photos/02-lobby.jpg", "width": 1280, "height": 960, "sha256": "95cad322ec5dfb74cfb98fea308135d52a37002470631019b87dbb188ce40b6d", "bytes": 337789, "caption": "Таулы мекен. Входная группа. Вымышленный объект, изображение создано ИИ.", "synthetic": true, "dataset": "demo"},
    {"imageUrl": "/demo-assets/zhk-06/photos/03-aerial.jpg", "width": 1280, "height": 960, "sha256": "dee613a2d891c2c73873cb711057e39749c456bd762b69ff671fe162d44ff0e2", "bytes": 558733, "caption": "Таулы мекен. Вид сверху. Вымышленный объект, изображение создано ИИ.", "synthetic": true, "dataset": "demo"},
    {"imageUrl": "/demo-assets/zhk-06/photos/04-courtyard.jpg", "width": 1280, "height": 960, "sha256": "4d0df5220312ab00929b076cac6ee3162dc1d646f123385068780ac2f6b29fc0", "bytes": 532030, "caption": "Таулы мекен. Двор. Вымышленный объект, изображение создано ИИ.", "synthetic": true, "dataset": "demo"},
  ] },
  {"projectId": "demo-eski", "complexId": 7, "name": "Берёзовая аллея", "address": "Оскемен, улица Берёзовая линия, 7 (вымышленный адрес)", "point": [82.607, 49.97], "synthetic": true, "dataset": "demo", photos: [
    {"imageUrl": "/demo-assets/zhk-07/photos/01-exterior.jpg", "width": 1280, "height": 960, "sha256": "095fd313e11b1c5d877ca7abc11346fe2af2ff90e1f0a882575aa4f9f432b0c6", "bytes": 419625, "caption": "Берёзовая аллея. Внешний вид. Вымышленный объект, изображение создано ИИ.", "synthetic": true, "dataset": "demo"},
    {"imageUrl": "/demo-assets/zhk-07/photos/02-playground.jpg", "width": 1280, "height": 960, "sha256": "604d4f026f2c01b822e07be8aa99f2400eec68ea019545095ef0e817ac36cca1", "bytes": 479755, "caption": "Берёзовая аллея. Детская площадка. Вымышленный объект, изображение создано ИИ.", "synthetic": true, "dataset": "demo"},
  ] },
  {"projectId": "demo-zharqyn", "complexId": 8, "name": "Северное сияние", "address": "Оскемен, улица Звёздная, 28 (вымышленный адрес)", "point": [82.588, 49.966], "synthetic": true, "dataset": "demo", photos: [
    {"imageUrl": "/demo-assets/zhk-08/photos/01-exterior.jpg", "width": 1280, "height": 960, "sha256": "a8d21508694c97ab27a9d771c0c4456f43708296e2bb163fc6799be1109d2a21", "bytes": 505408, "caption": "Северное сияние. Внешний вид. Вымышленный объект, изображение создано ИИ.", "synthetic": true, "dataset": "demo"},
    {"imageUrl": "/demo-assets/zhk-08/photos/02-lobby.jpg", "width": 1280, "height": 960, "sha256": "2b06045f43707ba25a808b0e0dae8cd69978779097f2d092f3d7f9c3d4138d9c", "bytes": 348539, "caption": "Северное сияние. Входная группа. Вымышленный объект, изображение создано ИИ.", "synthetic": true, "dataset": "demo"},
    {"imageUrl": "/demo-assets/zhk-08/photos/03-playground.jpg", "width": 1280, "height": 960, "sha256": "10960a2d2bc61d78adaae670b92f43ad373db2dca78ea56da94978ba5ef1cc14", "bytes": 494687, "caption": "Северное сияние. Детская площадка. Вымышленный объект, изображение создано ИИ.", "synthetic": true, "dataset": "demo"},
    {"imageUrl": "/demo-assets/zhk-08/photos/04-aerial.jpg", "width": 1280, "height": 960, "sha256": "c39d789ef8761a828430f2e5129b9b0cda5e7723f3c9394013d7413c2da2509a", "bytes": 573326, "caption": "Северное сияние. Вид сверху. Вымышленный объект, изображение создано ИИ.", "synthetic": true, "dataset": "demo"},
    {"imageUrl": "/demo-assets/zhk-08/photos/05-courtyard.jpg", "width": 1280, "height": 960, "sha256": "9a7199e05432be79695dcb7b53d8b5ad2323b5c13eb2171c7db2cdcfb01a7c7c", "bytes": 476354, "caption": "Северное сияние. Двор. Вымышленный объект, изображение создано ИИ.", "synthetic": true, "dataset": "demo"},
  ] },
];

// Literal banner copy from the authored asset manifest, not OCR or an AI verdict.
export const DEMO_BANNERS = [
  { projectId: 'demo-samal', materialIndex: 1, file: 'zhk-01/banners/01-1200x628.png', width: 1200, height: 628, text: 'ЖК 1\nКвартиры с видом\nна тихий двор\nВыбрать квартиру' },
  { projectId: 'demo-samal', materialIndex: 18, file: 'zhk-01/banners/02-300x600.png', width: 300, height: 600, text: 'ЖК 1\nСвоя\nквартира\nСмотреть планировки' },
  { projectId: 'demo-samal', materialIndex: 19, file: 'zhk-01/banners/03-970x250.png', width: 970, height: 250, text: 'ЖК 1\n2-комнатные квартиры\nВыбрать' },
  { projectId: 'demo-burkit', materialIndex: 2, file: 'zhk-03/banners/01-1080x1080.png', width: 1080, height: 1080, text: 'ЖК 3\nВыше города.\nБлиже к дому.\nОткрыть планировки' },
  { projectId: 'demo-burkit', materialIndex: 20, file: 'zhk-03/banners/02-1600x900.png', width: 1600, height: 900, text: 'ЖК 3\nБольше света\nв каждом дне\nКвартиры в продаже' },
  { projectId: 'demo-arly', materialIndex: 3, file: 'zhk-04/banners/01-728x90.png', width: 728, height: 90, text: 'ЖК 4\nКвартиры с собственным ритмом\nПодробнее' },
  { projectId: 'demo-bastau', materialIndex: 21, file: 'zhk-05/banners/01-1080x1350.png', width: 1080, height: 1350, text: 'ЖК 5\nМесто для\nбольшой жизни\nСемейные планировки' },
  { projectId: 'demo-bastau', materialIndex: 22, file: 'zhk-05/banners/02-1200x400.png', width: 1200, height: 400, text: 'ЖК 5\n3 комнаты для вашей семьи\nПосмотреть квартиры' },
  { projectId: 'demo-bastau', materialIndex: 23, file: 'zhk-05/banners/03-600x600.png', width: 600, height: 600, text: 'ЖК 5\nВаш новый\nадрес\nВыбрать квартиру' },
  { projectId: 'demo-eski', materialIndex: 24, file: 'zhk-07/banners/01-300x250.png', width: 300, height: 250, text: 'ЖК 7\nДом, куда\nхочется\nКвартиры' },
  { projectId: 'demo-zharqyn', materialIndex: 12, file: 'zhk-08/banners/01-1200x628.png', width: 1200, height: 628, text: 'ЖК 8\nКвартира.\nСад. Ваш дом.\nНайти свою планировку' },
  { projectId: 'demo-zharqyn', materialIndex: 25, file: 'zhk-08/banners/02-336x280.png', width: 336, height: 280, text: 'ЖК 8\n2 комнаты.\nБольше жизни.\nПосмотреть' },
] as const;
